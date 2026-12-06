import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  commitAndPush,
  ensureDetachedWorktree,
  getHeadSha,
  removeWorktree,
  scanDiffTextForSecrets,
  scanSecretsInStagedDiff,
  SecretScanError,
  setupRepo,
  syncWorkspaceBranch,
} from "./git.js";

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-git-test-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("git secret scanning and commitAndPush", () => {
  it("rejects staged Anthropic/OpenAI keys, AWS keys, GitHub tokens, private keys, and known secrets with redacted details", async () => {
    const repo = initRepo();
    try {
      const anthropicKey = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";
      const knownSecret = "my-super-secret-value-99";
      fs.writeFileSync(
        path.join(repo, "leak.ts"),
        `export const k = "${anthropicKey}";\nexport const s = "${knownSecret}";\n`,
        "utf8",
      );
      execFileSync("git", ["add", "leak.ts"], { cwd: repo });

      let caught: unknown = null;
      try {
        await scanSecretsInStagedDiff(repo, [knownSecret]);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof SecretScanError);
      assert.match(caught.message, /Anthropic\/OpenAI key/);
      assert.match(caught.message, /known secret value/);
      assert.equal(caught.message.includes(anthropicKey), false);
      assert.equal(caught.message.includes(knownSecret), false);

      // Private key header
      fs.writeFileSync(path.join(repo, "leak.ts"), "-----BEGIN RSA PRIVATE KEY-----\n", "utf8");
      execFileSync("git", ["add", "leak.ts"], { cwd: repo });
      await assert.rejects(() => scanSecretsInStagedDiff(repo, []), /private key header/);

      // GitHub token
      fs.writeFileSync(path.join(repo, "leak.ts"), "const g = 'ghp_1234567890abcdef1234567890abcdef';\n", "utf8");
      execFileSync("git", ["add", "leak.ts"], { cwd: repo });
      await assert.rejects(() => scanSecretsInStagedDiff(repo, []), /GitHub token/);

      // Clean change passes
      fs.writeFileSync(path.join(repo, "leak.ts"), "export const ok = true;\n", "utf8");
      execFileSync("git", ["add", "leak.ts"], { cwd: repo });
      await scanSecretsInStagedDiff(repo, [knownSecret]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("strips .opencode and ephemeral env files before commitAndPush to a bare remote", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-git-push-"));
    const bare = path.join(base, "remote.git");
    const work = path.join(base, "work");
    try {
      execFileSync("git", ["init", "--bare", "-q", bare]);
      execFileSync("git", ["clone", "-q", bare, work]);
      execFileSync("git", ["config", "user.name", "SDLC Agent"], { cwd: work });
      execFileSync("git", ["config", "user.email", "agent@sdlc.local"], { cwd: work });
      fs.writeFileSync(path.join(work, "index.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["add", "index.ts"], { cwd: work });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: work });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: work });
      execFileSync("git", ["checkout", "-q", "-b", "task/1-feat"], { cwd: work });

      fs.mkdirSync(path.join(work, ".opencode/agent"), { recursive: true });
      fs.writeFileSync(path.join(work, ".opencode/agent/sdlc-developer.md"), "agent", "utf8");
      fs.writeFileSync(path.join(work, ".env"), "SECRET=bad\n", "utf8");
      fs.writeFileSync(path.join(work, "index.ts"), "export const a = 2;\n", "utf8");

      const res = await commitAndPush({
        branchName: "task/1-feat",
        message: "Update a",
        cwd: work,
        gitProxyUrl: bare,
        runToken: "tok-123",
        envFilePaths: [".env"],
        knownSecrets: ["tok-123"],
      });

      assert.equal(res.pushed, true);
      assert.equal(res.noChanges, false);
      assert.ok(res.headSha && res.headSha.length === 40);
      assert.equal(fs.existsSync(path.join(work, ".opencode")), false);
      assert.equal(fs.existsSync(path.join(work, ".env")), false);

      const committedFiles = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
        cwd: work,
        encoding: "utf8",
      })
        .trim()
        .split("\n");
      assert.deepEqual(committedFiles, ["index.ts"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("allows removing leaked secrets in a diff while catching added sk-proj, gho, github_pat, and AKIA keys", () => {
    const removalDiff = [
      "diff --git a/config.ts b/config.ts",
      "--- a/config.ts",
      "+++ b/config.ts",
      "@@ -1 +1 @@",
      '-export const oldKey = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";',
      "+export const oldKey = process.env.ANTHROPIC_API_KEY ?? '';",
    ].join("\n");
    assert.deepEqual(scanDiffTextForSecrets(removalDiff, []), []);

    const addedDiff = [
      "+++ b/leaks.ts",
      '+const p = "sk-proj-abcdefghijklmnopqrstuvwxyz";',
      '+const o = "gho_1234567890abcdef1234567890abcdef";',
      '+const f = "github_pat_1234567890abcdef_1234567890";',
      '+const a = "AKIA1234567890ABCDEF";',
    ].join("\n");
    const findings = scanDiffTextForSecrets(addedDiff, []);
    assert.equal(findings.some((f) => f.includes("Anthropic/OpenAI key")), true);
    assert.equal(findings.some((f) => f.includes("GitHub token")), true);
    assert.equal(findings.some((f) => f.includes("AWS access key")), true);
  });

  it("preserves tracked .opencode files on commitAndPush and fetches existing remote branch updates in setupRepo", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-git-rerun-"));
    const bare = path.join(base, "remote.git");
    const seed = path.join(base, "seed");
    const worker = path.join(base, "worker");

    try {
      execFileSync("git", ["init", "--bare", "-q", bare]);
      execFileSync("git", ["clone", "-q", bare, seed]);
      execFileSync("git", ["config", "user.name", "Seed"], { cwd: seed });
      execFileSync("git", ["config", "user.email", "seed@example.com"], { cwd: seed });

      fs.mkdirSync(path.join(seed, ".opencode/agent"), { recursive: true });
      fs.writeFileSync(path.join(seed, ".opencode/opencode.json"), '{"keep":true}\n', "utf8");
      fs.writeFileSync(path.join(seed, ".opencode/agent/custom.md"), "custom\n", "utf8");
      fs.writeFileSync(path.join(seed, "app.ts"), "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "main init"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: seed });

      // Simulate an existing PR branch with an earlier commit
      execFileSync("git", ["checkout", "-q", "-b", "task/reject-loop"], { cwd: seed });
      fs.writeFileSync(path.join(seed, "app.ts"), "export const v = 2;\n", "utf8");
      execFileSync("git", ["add", "app.ts"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "first attempt"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/task/reject-loop"], { cwd: seed });

      // Initial worker checkout on branch
      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok-rerun",
        defaultBranch: "main",
        branchName: "task/reject-loop",
        checkoutMode: "branch",
        cwd: worker,
      });
      assert.equal(fs.readFileSync(path.join(worker, "app.ts"), "utf8"), "export const v = 2;\n");

      // Advance remote branch externally (e.g. TEST_WRITER or prior worker) and dirty worker dir
      fs.writeFileSync(path.join(seed, "extra.ts"), "export const e = 1;\n", "utf8");
      execFileSync("git", ["add", "extra.ts"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "remote update"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/task/reject-loop"], { cwd: seed });
      fs.writeFileSync(path.join(worker, "stale-untracked.txt"), "garbage", "utf8");

      // Re-run setupRepo on existing workdir
      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok-rerun",
        defaultBranch: "main",
        branchName: "task/reject-loop",
        checkoutMode: "branch",
        cwd: worker,
      });
      assert.equal(fs.existsSync(path.join(worker, "extra.ts")), true);
      assert.equal(fs.existsSync(path.join(worker, "stale-untracked.txt")), false);

      // Simulate SDLC injected agent + code edit, then commitAndPush
      fs.writeFileSync(path.join(worker, ".opencode/agent/sdlc-developer.md"), "ephemeral", "utf8");
      fs.writeFileSync(path.join(worker, "app.ts"), "export const v = 3;\n", "utf8");
      const res = await commitAndPush({
        branchName: "task/reject-loop",
        message: "Address review feedback",
        cwd: worker,
        gitProxyUrl: bare,
        runToken: "tok-rerun",
      });
      assert.equal(res.pushed, true);

      // Tracked .opencode files preserved, sdlc-developer.md removed, prior commits retained
      assert.equal(fs.readFileSync(path.join(worker, ".opencode/opencode.json"), "utf8"), '{"keep":true}\n');
      assert.equal(fs.readFileSync(path.join(worker, ".opencode/agent/custom.md"), "utf8"), "custom\n");
      assert.equal(fs.existsSync(path.join(worker, ".opencode/agent/sdlc-developer.md")), false);
      const logSubjects = execFileSync("git", ["log", "--format=%s", "-n", "3"], {
        cwd: worker,
        encoding: "utf8",
      })
        .trim()
        .split("\n");
      assert.deepEqual(logSubjects, ["Address review feedback", "remote update", "first attempt"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("syncWorkspaceBranch preserves untracked deps and ensureDetachedWorktree isolates read-only stages", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-git-wt-"));
    const bare = path.join(base, "remote.git");
    const seed = path.join(base, "seed");
    const workspace = path.join(base, "workspace");
    const reviewWt = path.join(base, "review-wt");

    try {
      execFileSync("git", ["init", "--bare", "-q", bare]);
      execFileSync("git", ["clone", "-q", bare, seed]);
      execFileSync("git", ["config", "user.name", "Seed"], { cwd: seed });
      execFileSync("git", ["config", "user.email", "seed@example.com"], { cwd: seed });
      fs.writeFileSync(path.join(seed, "README.md"), "# init\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: seed });

      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok-1",
        defaultBranch: "main",
        branchName: "task/wt",
        checkoutMode: "branch",
        cwd: workspace,
      });

      // Simulate warm deps and dirty tracked edit in /workspace
      fs.mkdirSync(path.join(workspace, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(workspace, "node_modules", "marker.txt"), "warm");
      fs.writeFileSync(path.join(workspace, "README.md"), "dirty edit\n");

      const syncedSha = await syncWorkspaceBranch({
        gitProxyUrl: bare,
        runToken: "tok-2",
        defaultBranch: "main",
        branchName: "task/wt",
        cwd: workspace,
      });
      assert.ok(syncedSha && /^[0-9a-f]{40}$/i.test(syncedSha));
      assert.equal(fs.readFileSync(path.join(workspace, "README.md"), "utf8"), "# init\n");
      assert.equal(fs.readFileSync(path.join(workspace, "node_modules", "marker.txt"), "utf8"), "warm");

      // Commit feature change, then pollute /workspace with .env and scratch file
      fs.writeFileSync(path.join(workspace, "feature.txt"), "hello\n");
      const pushed = await commitAndPush({
        branchName: "task/wt",
        message: "feat",
        cwd: workspace,
        gitProxyUrl: bare,
        runToken: "tok-2",
      });
      assert.ok(pushed.headSha);

      fs.writeFileSync(path.join(workspace, ".env"), "SECRET=xyz\n");
      fs.writeFileSync(path.join(workspace, "scratch.txt"), "uncommitted\n");

      const wtSha = await ensureDetachedWorktree({
        repoDir: workspace,
        worktreePath: reviewWt,
        targetSha: pushed.headSha,
        branchName: "task/wt",
        defaultBranch: "main",
        gitProxyUrl: bare,
        runToken: "tok-2",
      });

      assert.equal(wtSha, pushed.headSha);
      assert.equal(await getHeadSha(reviewWt), pushed.headSha);
      assert.equal(fs.readFileSync(path.join(reviewWt, "feature.txt"), "utf8"), "hello\n");
      assert.equal(fs.existsSync(path.join(reviewWt, ".env")), false);
      assert.equal(fs.existsSync(path.join(reviewWt, "scratch.txt")), false);

      await removeWorktree(workspace, reviewWt);
      assert.equal(fs.existsSync(reviewWt), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("checks out arbitrary branches, tags, and commit SHAs via checkoutMode 'ref'", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-git-ref-"));
    const bare = path.join(base, "remote.git");
    const seed = path.join(base, "seed");
    const dest = path.join(base, "dest");
    try {
      execFileSync("git", ["init", "--bare", "-q", bare]);
      execFileSync("git", ["clone", "-q", bare, seed]);
      execFileSync("git", ["config", "user.name", "Test"], { cwd: seed });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: seed });
      fs.writeFileSync(path.join(seed, "v.txt"), "v1\n");
      execFileSync("git", ["add", "v.txt"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "v1"], { cwd: seed });
      const v1Sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: seed, encoding: "utf8" }).trim();
      execFileSync("git", ["tag", "v1.0.0"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main", "refs/tags/v1.0.0"], { cwd: seed });

      execFileSync("git", ["checkout", "-q", "-b", "feat/e2e"], { cwd: seed });
      fs.writeFileSync(path.join(seed, "v.txt"), "v2\n");
      execFileSync("git", ["add", "v.txt"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/feat/e2e"], { cwd: seed });

      // Checkout branch ref
      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok",
        defaultBranch: "main",
        branchName: null,
        ref: "feat/e2e",
        checkoutMode: "ref",
        cwd: dest,
      });
      assert.equal(fs.readFileSync(path.join(dest, "v.txt"), "utf8"), "v2\n");

      // Checkout tag ref
      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok",
        defaultBranch: "main",
        branchName: null,
        ref: "v1.0.0",
        checkoutMode: "ref",
        cwd: dest,
      });
      assert.equal(await getHeadSha(dest), v1Sha);
      assert.equal(fs.readFileSync(path.join(dest, "v.txt"), "utf8"), "v1\n");

      // Checkout explicit commitSha
      await setupRepo({
        gitProxyUrl: bare,
        runToken: "tok",
        defaultBranch: "main",
        branchName: null,
        ref: "feat/e2e",
        commitSha: v1Sha,
        checkoutMode: "ref",
        cwd: dest,
      });
      assert.equal(await getHeadSha(dest), v1Sha);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

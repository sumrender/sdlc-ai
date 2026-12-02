import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  HANDOFF_TTL_MS,
  META_FILENAME,
  pruneWorkspaceHandoffs,
  saveWorkspaceHandoff,
  tryRestoreWorkspaceHandoff,
} from "./workspace-handoff.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepoWithCommit(repoDir: string): string {
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["remote", "add", "origin", "http://old-proxy.invalid/repo.git"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace-handoff", () => {
  it("saves and restores a workspace with untracked build artifacts and updates git origin", async () => {
    const cacheDir = makeTempDir("sdlc-handoff-cache-");
    const devRepo = makeTempDir("sdlc-handoff-dev-");
    const verifyRepo = makeTempDir("sdlc-handoff-verify-");
    const commitSha = initRepoWithCommit(devRepo);

    // Simulate built node_modules + dist left behind by DEVELOPMENT
    fs.mkdirSync(path.join(devRepo, "node_modules/pkg"), { recursive: true });
    fs.writeFileSync(path.join(devRepo, "node_modules/pkg/index.js"), "module.exports = 1;\n", "utf8");
    fs.mkdirSync(path.join(devRepo, "dist"), { recursive: true });
    fs.writeFileSync(path.join(devRepo, "dist/app.js"), "console.log('built');\n", "utf8");

    const logs: string[] = [];
    const saved = await saveWorkspaceHandoff({
      cacheDir,
      repoDir: devRepo,
      taskId: "task-123",
      commitSha,
      runtimeImage: "node:22",
      setupComponentIds: ["shared", "api"],
      log: (line) => logs.push(line),
    });
    assert.equal(saved, true);

    // Stale file in verifyRepo before restore should be replaced cleanly
    fs.writeFileSync(path.join(verifyRepo, "stale.txt"), "stale", "utf8");

    const restoreRes = await tryRestoreWorkspaceHandoff({
      cacheDir,
      repoDir: verifyRepo,
      taskId: "task-123",
      expectedHeadSha: commitSha,
      runtimeImage: "node:22",
      gitProxyUrl: "http://new-proxy.internal/repo.git",
      log: (line) => logs.push(line),
    });

    assert.equal(restoreRes.restored, true);
    assert.deepEqual(restoreRes.setupComponentIds, ["shared", "api"]);
    assert.equal(fs.existsSync(path.join(verifyRepo, "stale.txt")), false);
    assert.equal(fs.existsSync(path.join(verifyRepo, META_FILENAME)), false);
    assert.equal(fs.readFileSync(path.join(verifyRepo, "dist/app.js"), "utf8"), "console.log('built');\n");
    assert.equal(fs.readFileSync(path.join(verifyRepo, "node_modules/pkg/index.js"), "utf8"), "module.exports = 1;\n");

    const restoredSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: verifyRepo, encoding: "utf8" }).trim();
    assert.equal(restoredSha, commitSha);
    const originUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: verifyRepo,
      encoding: "utf8",
    }).trim();
    assert.equal(originUrl, "http://new-proxy.internal/repo.git");
  });

  it("falls back cleanly on runtimeImage mismatch, SHA mismatch, missing snapshot, or missing cacheDir", async () => {
    const missingCache = path.join(makeTempDir("sdlc-handoff-none-"), "absent");
    const devRepo = makeTempDir("sdlc-handoff-dev2-");
    const verifyRepo = makeTempDir("sdlc-handoff-verify2-");
    const commitSha = initRepoWithCommit(devRepo);

    assert.equal(
      await saveWorkspaceHandoff({
        cacheDir: missingCache,
        repoDir: devRepo,
        taskId: "task-1",
        commitSha,
        runtimeImage: "node:22",
        setupComponentIds: ["api"],
        log: () => undefined,
      }),
      false,
    );

    const cacheDir = makeTempDir("sdlc-handoff-cache2-");
    await saveWorkspaceHandoff({
      cacheDir,
      repoDir: devRepo,
      taskId: "task-1",
      commitSha,
      runtimeImage: "node:22",
      setupComponentIds: ["api"],
      log: () => undefined,
    });

    const imgMismatch = await tryRestoreWorkspaceHandoff({
      cacheDir,
      repoDir: verifyRepo,
      taskId: "task-1",
      expectedHeadSha: commitSha,
      runtimeImage: "mcr.microsoft.com/playwright:v1.62.1-noble",
      gitProxyUrl: "http://proxy/repo.git",
      log: () => undefined,
    });
    assert.equal(imgMismatch.restored, false);

    const shaMismatch = await tryRestoreWorkspaceHandoff({
      cacheDir,
      repoDir: verifyRepo,
      taskId: "task-1",
      expectedHeadSha: "b".repeat(40),
      runtimeImage: "node:22",
      gitProxyUrl: "http://proxy/repo.git",
      log: () => undefined,
    });
    assert.equal(shaMismatch.restored, false);
  });

  it("prunes expired snapshots, same-task older SHAs, stale temp dirs, and snapshots beyond MAX_PROJECT_HANDOFFS", () => {
    const cacheDir = makeTempDir("sdlc-handoff-prune-");
    const workspacesDir = path.join(cacheDir, "workspaces");
    const now = Date.now();

    // 1. Expired snapshot
    const expiredDir = path.join(workspacesDir, "task-old", "a".repeat(40));
    fs.mkdirSync(expiredDir, { recursive: true });
    fs.writeFileSync(
      path.join(expiredDir, META_FILENAME),
      JSON.stringify({
        version: 1,
        taskId: "task-old",
        commitSha: "a".repeat(40),
        runtimeImage: "node:22",
        setupComponentIds: [],
        createdAt: new Date(now - HANDOFF_TTL_MS - 10_000).toISOString(),
      }),
      "utf8",
    );

    // 2. Stale tmp dir
    const staleTmp = path.join(workspacesDir, "task-cur", ".tmp-stale");
    fs.mkdirSync(staleTmp, { recursive: true });
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

    // 3. Same-task old SHA vs kept SHA
    const keepSha = "c".repeat(40);
    const oldSha = "b".repeat(40);
    for (const [sha, ageMs] of [
      [oldSha, 5000],
      [keepSha, 1000],
    ] as const) {
      const dir = path.join(workspacesDir, "task-cur", sha);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, META_FILENAME),
        JSON.stringify({
          version: 1,
          taskId: "task-cur",
          commitSha: sha,
          runtimeImage: "node:22",
          setupComponentIds: [],
          createdAt: new Date(now - ageMs).toISOString(),
        }),
        "utf8",
      );
    }

    // 4. Two additional tasks so total fresh snapshots exceed maxSnapshots = 2
    for (const [idx, tid] of ["t-extra-1", "t-extra-2"].entries()) {
      const sha = `${idx + 1}`.repeat(40);
      const dir = path.join(workspacesDir, tid, sha);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, META_FILENAME),
        JSON.stringify({
          version: 1,
          taskId: tid,
          commitSha: sha,
          runtimeImage: "node:22",
          setupComponentIds: [],
          createdAt: new Date(now - (4000 - idx * 500)).toISOString(),
        }),
        "utf8",
      );
    }

    pruneWorkspaceHandoffs(cacheDir, {
      keepTaskId: "task-cur",
      keepSha,
      nowMs: now,
      maxSnapshots: 2,
    });

    assert.equal(fs.existsSync(expiredDir), false);
    assert.equal(fs.existsSync(staleTmp), false);
    assert.equal(fs.existsSync(path.join(workspacesDir, "task-cur", oldSha)), false);
    assert.equal(fs.existsSync(path.join(workspacesDir, "task-cur", keepSha)), true);
    // t-extra-1 was oldest survivor after expired & oldSha were removed, so it is evicted to honor maxSnapshots=2
    assert.equal(fs.existsSync(path.join(workspacesDir, "t-extra-1")), false);
    assert.equal(fs.existsSync(path.join(workspacesDir, "t-extra-2")), true);
  });
});

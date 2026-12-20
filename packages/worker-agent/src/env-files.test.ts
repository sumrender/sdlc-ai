import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveSafeRepoPath, withEnvFiles } from "./env-files.js";

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-env-test-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  return dir;
}

describe("withEnvFiles", () => {
  it("creates ephemeral env files with resolved secrets and removes them on success", async () => {
    const repo = makeTempGitRepo();
    try {
      const target = path.join(repo, "apps/api/.env");
      let sawContent = "";

      const result = await withEnvFiles(
        repo,
        [{ path: "apps/api/.env", content: "DB_PASS=${{ secrets.DB_PASS }}\nPORT=4000\n" }],
        { DB_PASS: "super-secret" },
        async (createdPaths) => {
          assert.deepEqual(createdPaths, ["apps/api/.env"]);
          sawContent = fs.readFileSync(target, "utf8");
          return "ok";
        },
      );

      assert.equal(result, "ok");
      assert.equal(sawContent, "DB_PASS=super-secret\nPORT=4000\n");
      assert.equal(fs.existsSync(target), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("removes created env files even when the callback throws", async () => {
    const repo = makeTempGitRepo();
    try {
      const target = path.join(repo, ".env.local");
      await assert.rejects(
        () =>
          withEnvFiles(
            repo,
            [{ path: ".env.local", content: "TOKEN=${{ secrets.TOK }}" }],
            { TOK: "abc" },
            async () => {
              assert.equal(fs.existsSync(target), true);
              throw new Error("boom");
            },
          ),
        /boom/,
      );
      assert.equal(fs.existsSync(target), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a git-tracked file", async () => {
    const repo = makeTempGitRepo();
    try {
      const tracked = path.join(repo, ".env.example");
      fs.writeFileSync(tracked, "ORIGINAL=1\n", "utf8");
      execFileSync("git", ["add", ".env.example"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "track env example"], { cwd: repo });

      await assert.rejects(
        () =>
          withEnvFiles(
            repo,
            [{ path: ".env.example", content: "OVERWRITTEN=1\n" }],
            {},
            async () => undefined,
          ),
        /Refusing to overwrite git-tracked file/,
      );
      assert.equal(fs.readFileSync(tracked, "utf8"), "ORIGINAL=1\n");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("resolveSafeRepoPath", () => {
  it("rejects env files that escape the repo through a symlinked directory", () => {
    const repo = makeTempGitRepo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-env-outside-"));
    try {
      fs.symlinkSync(outside, path.join(repo, "linked"), "dir");
      assert.throws(() => resolveSafeRepoPath(repo, "linked/.env"), /escapes repository root via symlink/);
      assert.throws(() => resolveSafeRepoPath(repo, "linked/nested/.env"), /escapes repository root via symlink/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects a dangling symlink pointing outside the repo", () => {
    const repo = makeTempGitRepo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-env-outside-"));
    try {
      fs.symlinkSync(path.join(outside, "missing.env"), path.join(repo, ".env"));
      assert.throws(() => resolveSafeRepoPath(repo, ".env"), /escapes repository root via symlink/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("allows symlinks that stay inside the repo and paths that do not exist yet", () => {
    const repo = makeTempGitRepo();
    try {
      fs.mkdirSync(path.join(repo, "real"));
      fs.symlinkSync(path.join(repo, "real"), path.join(repo, "alias"), "dir");
      assert.equal(resolveSafeRepoPath(repo, "alias/.env"), path.join(path.resolve(repo), "alias/.env"));
      assert.equal(resolveSafeRepoPath(repo, "new/dir/.env"), path.join(path.resolve(repo), "new/dir/.env"));
      assert.throws(() => resolveSafeRepoPath(repo, "../.env"), /escapes repository root/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

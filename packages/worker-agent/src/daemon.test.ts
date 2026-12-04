import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ProjectConfigV3Schema, type ProjectConfigV3, type RunSpec, type SandboxBootstrapSpec } from "@sdlc-ai/shared";
import { runSandboxDaemon } from "./daemon.js";
import { ensureDetachedWorktree, setupRepo, syncWorkspaceBranch } from "./git.js";
import type { AgentHarness } from "./harness/types.js";

function makeConfig(): ProjectConfigV3 {
  return ProjectConfigV3Schema.parse({
    version: 3,
    runtime: {
      image: "node:22-alpine",
      resources: { cpu: 1, memoryMb: 1024 },
      sidecars: [],
      env: {},
    },
    components: [
      {
        id: "app",
        name: "App",
        paths: ["src/**"],
        setup: [{ name: "install", command: "npm ci" }],
        verify: {
          includeDependencySetup: true,
          setupComponents: ["app"],
          tests: [{ name: "e2e", command: "npx playwright test" }],
        },
      },
    ],
    reviewers: [
      { id: "frontend", name: "Frontend", appliesTo: ["app"], checklist: ["UI"] },
      { id: "security", name: "Security", appliesTo: ["app"], checklist: ["Auth"] },
    ],
    pipeline: [
      { id: "development", name: "Dev", kind: "DEVELOPMENT", maxCheckFixLoops: 1 },
      { id: "verify-app", name: "Verify", kind: "VERIFY_COMPONENT", componentId: "app" },
      {
        id: "agent-review",
        name: "Review",
        kind: "AGENT_REVIEW",
        reviewerIds: ["frontend", "security"],
        onReject: "human_review",
      },
      { id: "human-review", name: "Human", kind: "HUMAN_REVIEW" },
    ],
    agent: {
      models: { developer: "opencode/big-pickle", fast: "opencode/big-pickle" },
    },
    preview: {
      enabled: true,
      autoStartOnHumanReview: false,
      setupComponents: ["app"],
      prepare: [],
      processes: [{ name: "web", command: "npm start", readyUrl: "http://127.0.0.1:3000" }],
      expose: { port: 3000, path: "/", rewriteHost: true },
      ttlMinutes: 30,
    },
  });
}

describe("runSandboxDaemon", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeAllConnections?.();
            s.close(() => resolve());
          }),
      ),
    );
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("reuses warm container across DEV -> VERIFY (skipping setup) -> 2 parallel REVIEWERS on clean worktree -> PREVIEW cancel -> SHUTDOWN handoff", async () => {
    const base = makeTempDir("sdlc-daemon-test-");
    const bare = path.join(base, "remote.git");
    const seed = path.join(base, "seed");
    const workspace = path.join(base, "workspace");
    const cacheDir = path.join(base, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });

    execFileSync("git", ["init", "--bare", "-q", bare]);
    execFileSync("git", ["clone", "-q", bare, seed]);
    execFileSync("git", ["config", "user.name", "Seed"], { cwd: seed });
    execFileSync("git", ["config", "user.email", "seed@example.com"], { cwd: seed });
    fs.writeFileSync(path.join(seed, "README.md"), "# app\n");
    execFileSync("git", ["add", "-A"], { cwd: seed });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: seed });
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: seed });
    execFileSync("git", ["checkout", "-q", "-b", "task/1"], { cwd: seed });
    fs.writeFileSync(path.join(seed, "feature.txt"), "v1\n");
    execFileSync("git", ["add", "-A"], { cwd: seed });
    execFileSync("git", ["commit", "-q", "-m", "feat 1"], { cwd: seed });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: seed, encoding: "utf8" }).trim();
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/task/1"], { cwd: seed });

    const cfg = makeConfig();
    const specs = new Map<string, RunSpec>();
    const completions = new Map<string, Record<string, unknown>>();
    const logsByRun = new Map<string, string[]>();
    let readyCount = 0;
    let sseRes: http.ServerResponse | null = null;
    let resolveReady!: () => void;
    let resolveStream!: () => void;
    const readyPromise = new Promise<void>((r) => {
      resolveReady = r;
    });
    const streamPromise = new Promise<void>((r) => {
      resolveStream = r;
    });
    const completionWaiters = new Map<string, () => void>();
    const waitCompletion = (runId: string) =>
      completions.has(runId)
        ? Promise.resolve()
        : new Promise<void>((r) => completionWaiters.set(runId, r));

    const apiServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/internal/sandboxes/sb-1/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": connected\n\n");
        sseRes = res;
        resolveStream();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "GET" && url.pathname === "/internal/sandboxes/sb-1/spec") {
          const baseOrigin = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`;
          const bootstrap: SandboxBootstrapSpec = {
            sandboxId: "sb-1",
            taskId: "task-1",
            projectId: "proj-1",
            repo: { owner: "o", repo: "r", defaultBranch: "main", branchName: "task/1" },
            config: cfg,
            sidecarSecrets: {},
            gitProxyUrl: `${baseOrigin}/internal/proxy/git`,
            llmProxyUrl: `${baseOrigin}/internal/proxy/llm`,
            streamUrl: `${baseOrigin}/internal/sandboxes/sb-1/stream`,
            readyUrl: `${baseOrigin}/internal/sandboxes/sb-1/ready`,
            heartbeatUrl: `${baseOrigin}/internal/sandboxes/sb-1/heartbeat`,
            tokenRefreshUrl: `${baseOrigin}/internal/sandboxes/sb-1/token/refresh`,
            runTokenRefreshUrlTemplate: `${baseOrigin}/internal/sandboxes/sb-1/runs/:runId/token/refresh`,
            idleTimeoutSec: 1200,
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(bootstrap));
          return;
        }
        if (req.method === "POST" && url.pathname === "/internal/sandboxes/sb-1/ready") {
          readyCount += 1;
          resolveReady();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/internal/sandboxes/sb-1/heartbeat") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const specMatch = url.pathname.match(/^\/internal\/runs\/([^/]+)\/spec$/);
        if (req.method === "GET" && specMatch?.[1]) {
          const spec = specs.get(specMatch[1]);
          res.writeHead(spec ? 200 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify(spec ?? {}));
          return;
        }
        const logMatch = url.pathname.match(/^\/internal\/runs\/([^/]+)\/logs$/);
        if (req.method === "POST" && logMatch?.[1]) {
          const parsed = JSON.parse(body) as { entries: Array<{ line: string }> };
          const arr = logsByRun.get(logMatch[1]) ?? [];
          arr.push(...parsed.entries.map((e) => e.line));
          logsByRun.set(logMatch[1], arr);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const compMatch = url.pathname.match(/^\/internal\/runs\/([^/]+)\/complete$/);
        if (req.method === "POST" && compMatch?.[1]) {
          const rid = compMatch[1];
          completions.set(rid, JSON.parse(body) as Record<string, unknown>);
          completionWaiters.get(rid)?.();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ controlState: "RUNNING", commands: [] }));
      });
    });
    servers.push(apiServer);
    await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`;

    let setupCallCount = 0;
    let handoffSaved = false;
    const reviewRepoDirs: string[] = [];
    let activeReviewerCount = 0;
    let maxConcurrentReviewers = 0;

    const fakeHarness: AgentHarness = {
      async run(opts) {
        if (opts.agentName.startsWith("sdlc-reviewer-")) {
          reviewRepoDirs.push(opts.repoDir);
          activeReviewerCount += 1;
          maxConcurrentReviewers = Math.max(maxConcurrentReviewers, activeReviewerCount);
          await new Promise((r) => setTimeout(r, 40));
          activeReviewerCount -= 1;
          return { text: '```json\n{"verdict":"PASS","findings":[]}\n```', sessionId: `ses-${opts.runId}`, exitCode: 0, timedOut: false };
        }
        return { text: "Implemented", sessionId: `ses-${opts.runId}`, exitCode: 0, timedOut: false };
      },
    };

    const daemonAbort = new AbortController();
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: workspace,
      },
      {
        signal: daemonAbort.signal,
        harness: fakeHarness,
        resolveCacheDir: () => cacheDir,
        runPreflight: async () => undefined,
        waitForSidecars: async () => undefined,
        setupRepo: (opts) => setupRepo({ ...opts, gitProxyUrl: bare }),
        syncWorkspaceBranch: (opts) => syncWorkspaceBranch({ ...opts, gitProxyUrl: bare }),
        ensureDetachedWorktree: (opts) => ensureDetachedWorktree({ ...opts, gitProxyUrl: bare }),
        runSetupCommands: async (_spec, _dir, comps) => {
          setupCallCount += comps.length;
        },
        executeStage: async (ctx) => {
          if (ctx.spec.runKind === "PREVIEW") {
            await new Promise<void>((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { status: "CANCELLED", exitCode: 0, error: null };
          }
          if (ctx.spec.stageKind === "DEVELOPMENT") {
            fs.writeFileSync(path.join(ctx.repoDir, "untracked-dev.txt"), "secret-scratch\n");
            return { status: "COMPLETED", exitCode: 0, error: null, commitSha: headSha, opencodeSessionId: "ses-dev" };
          }
          if (ctx.spec.stageKind === "VERIFY_COMPONENT") {
            return { status: "COMPLETED", exitCode: 0, error: null, testSummary: { passed: 1, failed: 0, skipped: 0, summaryMarkdown: "ok", coverageChecked: false, generatedSpecPath: null } };
          }
          if (ctx.spec.stageKind === "AGENT_REVIEW") {
            // Verify clean detached worktree has zero untracked files from /workspace
            assert.notEqual(path.resolve(ctx.repoDir), path.resolve(workspace));
            assert.equal(fs.existsSync(path.join(ctx.repoDir, "untracked-dev.txt")), false);
            const res = await ctx.harness.run({
              runId: ctx.spec.runId,
              repoDir: ctx.repoDir,
              agentName: `sdlc-reviewer-${ctx.spec.reviewerId}`,
              agentDescription: "Rev",
              agentRolePrompt: "Rev",
              permissionMode: "read-only",
              model: "opencode/big-pickle",
              prompt: "Review",
              llmProxyUrl: ctx.spec.llmProxyUrl,
              runToken: ctx.runToken,
              timeoutMs: 5000,
              onLine: ctx.log,
            });
            return { status: "COMPLETED", exitCode: 0, error: null, opencodeSessionId: res.sessionId, review: { verdict: "PASS", findings: [] } };
          }
          return { status: "FAILED", exitCode: 1, error: "unexpected" };
        },
        saveWorkspaceHandoff: async () => {
          handoffSaved = true;
          return true;
        },
      },
    );

    const makeSpec = (runId: string, overrides: Partial<RunSpec>): RunSpec => ({
      runId,
      runKind: "DEVELOPER",
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "development",
      stageKind: "DEVELOPMENT",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "o", repo: "r", defaultBranch: "main", branchName: "task/1", headSha },
      task: { title: "T", description: "D", plan: null, pendingFeedback: null, pullRequestNumber: null, pullRequestUrl: null },
      config: cfg,
      gitProxyUrl: `${origin}/internal/proxy/git`,
      llmProxyUrl: `${origin}/internal/proxy/llm`,
      artifactUploadUrl: `${origin}/internal/runs/${runId}/artifacts`,
      logUrl: `${origin}/internal/runs/${runId}/logs`,
      completeUrl: `${origin}/internal/runs/${runId}/complete`,
      controlUrl: `${origin}/internal/runs/${runId}/control`,
      stateUrl: `${origin}/internal/runs/${runId}/state`,
      agentPrompt: "Do work",
      resolvedSecrets: {},
      componentIds: ["app"],
      commandGateCommands: [],
      verifyComponentId: null,
      reviewerId: null,
      model: null,
      ...overrides,
    });

    const sendCmd = (cmd: Record<string, unknown>) => {
      assert.ok(sseRes);
      sseRes.write(`data: ${JSON.stringify(cmd)}\n\n`);
    };

    try {
      await Promise.race([
        Promise.all([readyPromise, streamPromise]),
        daemonPromise.then((code) => {
          throw new Error(`Daemon exited early with code ${code}`);
        }),
      ]);
      assert.equal(readyCount, 1);

      // 1. DEV
      specs.set("r-dev", makeSpec("r-dev", {}));
      sendCmd({ type: "START_RUN", runId: "r-dev", runSpecUrl: `${origin}/internal/runs/r-dev/spec`, runToken: "t-dev" });
      await waitCompletion("r-dev");
      assert.equal(completions.get("r-dev")?.status, "COMPLETED");
      assert.equal(setupCallCount, 1);

      // 2. VERIFY (should skip setup!)
      specs.set("r-ver", makeSpec("r-ver", { runKind: "VERIFY", stageId: "verify-app", stageKind: "VERIFY_COMPONENT", verifyComponentId: "app", agentPrompt: null }));
      sendCmd({ type: "START_RUN", runId: "r-ver", runSpecUrl: `${origin}/internal/runs/r-ver/spec`, runToken: "t-ver" });
      await waitCompletion("r-ver");
      assert.equal(completions.get("r-ver")?.status, "COMPLETED");
      assert.equal(setupCallCount, 1);
      assert.ok(logsByRun.get("r-ver")?.some((l) => l.includes("Setup skipped")));

      // 3. Two parallel AGENT_REVIEW runs on the same detached clean worktree
      specs.set("r-rev1", makeSpec("r-rev1", { runKind: "REVIEWER", stageId: "agent-review", stageKind: "AGENT_REVIEW", reviewerId: "frontend" }));
      specs.set("r-rev2", makeSpec("r-rev2", { runKind: "REVIEWER", stageId: "agent-review", stageKind: "AGENT_REVIEW", reviewerId: "security" }));
      sendCmd({ type: "START_RUN", runId: "r-rev1", runSpecUrl: `${origin}/internal/runs/r-rev1/spec`, runToken: "t-rev1" });
      sendCmd({ type: "START_RUN", runId: "r-rev2", runSpecUrl: `${origin}/internal/runs/r-rev2/spec`, runToken: "t-rev2" });
      await Promise.all([waitCompletion("r-rev1"), waitCompletion("r-rev2")]);
      assert.equal(completions.get("r-rev1")?.status, "COMPLETED");
      assert.equal(completions.get("r-rev2")?.status, "COMPLETED");
      assert.equal(maxConcurrentReviewers, 2);
      assert.equal(reviewRepoDirs[0], reviewRepoDirs[1]);
      assert.equal(fs.existsSync(reviewRepoDirs[0]!), false);

      // 4. PREVIEW start + cancel without killing daemon
      specs.set(
        "r-prev",
        makeSpec("r-prev", {
          runKind: "PREVIEW",
          stageId: "preview",
          stageKind: "HUMAN_REVIEW",
          agentPrompt: null,
          previewReadyUrl: `${origin}/internal/runs/r-prev/preview-ready`,
        }),
      );
      sendCmd({ type: "START_RUN", runId: "r-prev", runSpecUrl: `${origin}/internal/runs/r-prev/spec`, runToken: "t-prev" });
      await new Promise((r) => setTimeout(r, 80));
      sendCmd({ type: "RUN_CONTROL", runId: "r-prev", kind: "CANCEL", message: "Stop preview" });
      await waitCompletion("r-prev");
      assert.equal(completions.get("r-prev")?.status, "CANCELLED");

      // 5. SHUTDOWN saves handoff and exits 0
      sendCmd({ type: "SHUTDOWN", reason: "Idle timeout", saveHandoff: true });
      const exitCode = await daemonPromise;
      assert.equal(exitCode, 0);
      assert.equal(handoffSaved, true);
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
    }
  });
});

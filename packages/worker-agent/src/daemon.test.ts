import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ProjectConfigV3Schema, type ProjectConfigV3, type RunSpec, type SandboxBootstrapSpec } from "@sdlc-ai/shared";
import { computeRunWatchdogMs, runSandboxDaemon, type DaemonDeps } from "./daemon.js";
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
        // Isolated per test: the default state dir is shared under os.tmpdir().
        SDLC_STATE_DIR: path.join(base, "state"),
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
              // Under load the cancel can land before the stage starts.
              if (ctx.signal.aborted) return resolve();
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

/**
 * Lightweight daemon fixture: a fake control plane plus stubbed repo/stage
 * dependencies, for exercising delivery, idle and watchdog behaviour.
 */
interface FakeControlPlane {
  origin: string;
  /** While true, POST /complete answers 503 (the API task is being replaced). */
  outage: boolean;
  completeAttempts: Map<string, Array<{ auth: string | undefined; body: Record<string, unknown> }>>;
  completions: Map<string, Record<string, unknown>>;
  heartbeats: Array<{ activeRunIds: string[] }>;
  runTokenRefreshes: string[];
  specs: Map<string, RunSpec>;
  /** Raw 200 bodies served instead of a spec. */
  rawSpecs: Map<string, string>;
  /** Holds every spec response until it resolves. */
  specGate: Promise<void> | null;
  specRequests: string[];
  /** Number of upcoming `POST ready` calls to fail with 503. */
  readyFailures: number;
  readyAttempts: number;
  /** Number of upcoming stream subscriptions to reject with 401. */
  stream401s: number;
  streamAuths: Array<string | undefined>;
  sandboxTokenRefreshes: number;
  send(cmd: Record<string, unknown>): void;
  ready: Promise<void>;
  close(): Promise<void>;
}

async function startFakeControlPlane(cfg: ProjectConfigV3, idleTimeoutSec: number): Promise<FakeControlPlane> {
  let sseRes: http.ServerResponse | null = null;
  let resolveReady!: () => void;
  let resolveStream!: () => void;
  const readyPromise = new Promise<void>((r) => (resolveReady = r));
  const streamPromise = new Promise<void>((r) => (resolveStream = r));
  const json = (res: http.ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const plane: FakeControlPlane = {
    origin: "",
    outage: false,
    completeAttempts: new Map(),
    completions: new Map(),
    heartbeats: [],
    runTokenRefreshes: [],
    specs: new Map(),
    rawSpecs: new Map(),
    specGate: null,
    specRequests: [],
    readyFailures: 0,
    readyAttempts: 0,
    stream401s: 0,
    streamAuths: [],
    sandboxTokenRefreshes: 0,
    send(cmd) {
      assert.ok(sseRes, "daemon has not opened the command stream yet");
      sseRes.write(`data: ${JSON.stringify(cmd)}\n\n`);
    },
    ready: Promise.all([readyPromise, streamPromise]).then(() => undefined),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/internal/sandboxes/sb-1/stream") {
      plane.streamAuths.push(req.headers.authorization);
      if (plane.stream401s > 0) {
        plane.stream401s -= 1;
        return json(res, 401, { error: "Unauthorized" });
      }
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
        const bootstrap: SandboxBootstrapSpec = {
          sandboxId: "sb-1",
          taskId: "task-1",
          projectId: "proj-1",
          repo: { owner: "o", repo: "r", defaultBranch: "main", branchName: null },
          config: cfg,
          sidecarSecrets: {},
          gitProxyUrl: `${plane.origin}/internal/proxy/git`,
          llmProxyUrl: `${plane.origin}/internal/proxy/llm`,
          streamUrl: `${plane.origin}/internal/sandboxes/sb-1/stream`,
          readyUrl: `${plane.origin}/internal/sandboxes/sb-1/ready`,
          heartbeatUrl: `${plane.origin}/internal/sandboxes/sb-1/heartbeat`,
          tokenRefreshUrl: `${plane.origin}/internal/sandboxes/sb-1/token/refresh`,
          runTokenRefreshUrlTemplate: `${plane.origin}/internal/sandboxes/sb-1/runs/:runId/token/refresh`,
          idleTimeoutSec,
        };
        return json(res, 200, bootstrap);
      }
      if (req.method === "POST" && url.pathname === "/internal/sandboxes/sb-1/ready") {
        plane.readyAttempts += 1;
        if (plane.readyFailures > 0) {
          plane.readyFailures -= 1;
          return json(res, 503, { error: "Service Unavailable" });
        }
        resolveReady();
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/internal/sandboxes/sb-1/token/refresh") {
        plane.sandboxTokenRefreshes += 1;
        return json(res, 200, {
          token: `sb-tok-${plane.sandboxTokenRefreshes}`,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (req.method === "POST" && url.pathname === "/internal/sandboxes/sb-1/heartbeat") {
        plane.heartbeats.push(JSON.parse(body) as { activeRunIds: string[] });
        return json(res, 200, { ok: true });
      }
      const refreshMatch = url.pathname.match(/^\/internal\/sandboxes\/sb-1\/runs\/([^/]+)\/token\/refresh$/);
      if (req.method === "POST" && refreshMatch?.[1]) {
        plane.runTokenRefreshes.push(refreshMatch[1]);
        return json(res, 200, { token: `fresh-${refreshMatch[1]}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
      }
      const specMatch = url.pathname.match(/^\/internal\/runs\/([^/]+)\/spec$/);
      if (req.method === "GET" && specMatch?.[1]) {
        const rid = specMatch[1];
        plane.specRequests.push(rid);
        void Promise.resolve(plane.specGate).then(() => {
          const raw = plane.rawSpecs.get(rid);
          if (raw !== undefined) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(raw);
            return;
          }
          const spec = plane.specs.get(rid);
          json(res, spec ? 200 : 404, spec ?? {});
        });
        return;
      }
      const compMatch = url.pathname.match(/^\/internal\/runs\/([^/]+)\/complete$/);
      if (req.method === "POST" && compMatch?.[1]) {
        const rid = compMatch[1];
        const attempts = plane.completeAttempts.get(rid) ?? [];
        const parsed = JSON.parse(body) as Record<string, unknown>;
        attempts.push({ auth: req.headers.authorization, body: parsed });
        plane.completeAttempts.set(rid, attempts);
        if (plane.outage) return json(res, 503, { error: "Service Unavailable" });
        plane.completions.set(rid, parsed);
        return json(res, 200, { ok: true });
      }
      return json(res, 200, { controlState: "RUNNING", commands: [] });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  plane.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return plane;
}

function makeVerifySpec(plane: FakeControlPlane, cfg: ProjectConfigV3, runId: string): RunSpec {
  return {
    runId,
    runKind: "VERIFY",
    taskId: "task-1",
    projectId: "proj-1",
    stageId: "verify-app",
    stageKind: "VERIFY_COMPONENT",
    stageVisit: 1,
    attempt: 1,
    repo: { owner: "o", repo: "r", defaultBranch: "main", branchName: "task/1" },
    task: { title: "T", description: "D", plan: null, pendingFeedback: null, pullRequestNumber: null, pullRequestUrl: null },
    config: cfg,
    gitProxyUrl: `${plane.origin}/internal/proxy/git`,
    llmProxyUrl: `${plane.origin}/internal/proxy/llm`,
    artifactUploadUrl: `${plane.origin}/internal/runs/${runId}/artifacts`,
    logUrl: `${plane.origin}/internal/runs/${runId}/logs`,
    completeUrl: `${plane.origin}/internal/runs/${runId}/complete`,
    controlUrl: `${plane.origin}/internal/runs/${runId}/control`,
    stateUrl: `${plane.origin}/internal/runs/${runId}/state`,
    agentPrompt: null,
    resolvedSecrets: {},
    componentIds: ["app"],
    commandGateCommands: [],
    verifyComponentId: "app",
    reviewerId: null,
    model: null,
  };
}

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("runSandboxDaemon durability, idle and watchdog", () => {
  const tempDirs: string[] = [];
  const planes: FakeControlPlane[] = [];

  afterEach(async () => {
    await Promise.all(planes.splice(0).map((p) => p.close()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-daemon-dur-"));
    tempDirs.push(dir);
    return dir;
  }

  const noopHarness: AgentHarness = {
    async run() {
      return { text: "", sessionId: null, exitCode: 0, timedOut: false };
    },
  };

  function baseDeps(base: string, signal: AbortSignal, overrides: DaemonDeps): DaemonDeps {
    return {
      signal,
      harness: noopHarness,
      stateDir: path.join(base, "state"),
      resolveCacheDir: () => path.join(base, "cache"),
      runPreflight: async () => undefined,
      waitForSidecars: async () => undefined,
      setupRepo: async () => undefined,
      syncWorkspaceBranch: async () => null,
      getHeadSha: async () => null,
      runSetupCommands: async () => undefined,
      saveWorkspaceHandoff: async () => true,
      heartbeatIntervalMs: 15,
      ...overrides,
    };
  }

  it("derives the watchdog budget from each run's configured timeout", () => {
    const cfg = makeConfig();
    const min = 60_000;
    const t = cfg.agent.timeoutMin;
    assert.equal(computeRunWatchdogMs({ runKind: "DEVELOPER", stageKind: "DEVELOPMENT", config: cfg }), t.development * min * 4 + 30 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "DEVELOPER", stageKind: "DEVELOPMENT", timeoutSec: 600, config: cfg }), 600_000 * 4 + 30 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "PLANNER", stageKind: "PLANNING", config: cfg }), t.planning * min * 2 + 15 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "REVIEWER", stageKind: "AGENT_REVIEW", config: cfg }), t.review * min * 2 + 15 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "TEST_WRITER", stageKind: "VERIFY_COMPONENT", config: cfg }), t.testWriter * min * 4 + 30 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "VERIFY", stageKind: "VERIFY_COMPONENT", timeoutSec: 900, config: cfg }), 900_000 + 60 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "VERIFY", stageKind: "VERIFY_COMPONENT", config: cfg }), 6 * 60 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "PREVIEW", stageKind: "HUMAN_REVIEW", timeoutSec: 1800, config: cfg }), 1_800_000 + 10 * min);
    assert.equal(computeRunWatchdogMs({ runKind: "PREVIEW", stageKind: "HUMAN_REVIEW", config: cfg }), 24 * 60 * min);
  });

  it("retries POST ready on 5xx and refreshes the sandbox token when the command stream returns 401", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const cfg = makeConfig();
    const plane = await startFakeControlPlane(cfg, 60);
    planes.push(plane);
    plane.readyFailures = 2;
    plane.stream401s = 1;

    const hadToken = process.env.SDLC_SANDBOX_TOKEN;
    const daemonAbort = new AbortController();
    const env: NodeJS.ProcessEnv = {
      SDLC_SANDBOX_ID: "sb-1",
      SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
      SDLC_SANDBOX_TOKEN: "sb-tok",
      SDLC_WORKSPACE_DIR: workspace,
    };
    const daemonPromise = runSandboxDaemon(env, baseDeps(base, daemonAbort.signal, {}));
    try {
      await Promise.race([plane.ready, daemonPromise.then(() => Promise.reject(new Error("daemon exited early")))]);
      assert.equal(plane.readyAttempts, 3);
      assert.equal(plane.sandboxTokenRefreshes, 1);
      assert.deepEqual(plane.streamAuths.slice(0, 2), ["Bearer sb-tok", "Bearer sb-tok-1"]);
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
      if (hadToken === undefined) delete process.env.SDLC_SANDBOX_TOKEN;
      else process.env.SDLC_SANDBOX_TOKEN = hadToken;
    }
  });

  it("keeps a completion that finished during an API outage, stays alive past the idle timeout, and delivers it when the API returns", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const cfg = makeConfig();
    // 1s idle timeout: the outage below lasts longer than that.
    const plane = await startFakeControlPlane(cfg, 1);
    planes.push(plane);

    const hadToken = process.env.SDLC_SANDBOX_TOKEN;
    process.env.SDLC_SANDBOX_TOKEN = "sb-tok";
    let stageRuns = 0;
    const daemonAbort = new AbortController();
    const env: NodeJS.ProcessEnv = {
      SDLC_SANDBOX_ID: "sb-1",
      SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
      SDLC_SANDBOX_TOKEN: "sb-tok",
      SDLC_WORKSPACE_DIR: workspace,
    };
    let exited: number | null = null;
    const daemonPromise = runSandboxDaemon(
      env,
      baseDeps(base, daemonAbort.signal, {
        completion: { inlineWaitMs: 30, baseDelayMs: 5, maxDelayMs: 40 },
        executeStage: async () => {
          stageRuns += 1;
          return { status: "COMPLETED", exitCode: 0, error: null, commitSha: null };
        },
      }),
    ).then((code) => (exited = code));

    try {
      await Promise.race([plane.ready, daemonPromise.then(() => Promise.reject(new Error("daemon exited early")))]);

      // The sandbox token lives only in daemon memory from here on.
      assert.equal(env.SDLC_SANDBOX_TOKEN, undefined);
      assert.equal(process.env.SDLC_SANDBOX_TOKEN, undefined);

      plane.outage = true;
      plane.specs.set("r-1", makeVerifySpec(plane, cfg, "r-1"));
      const start = { type: "START_RUN", runId: "r-1", runSpecUrl: `${plane.origin}/internal/runs/r-1/spec`, runToken: "t-1" };
      plane.send(start);

      // Far more than the old 3 attempts / ~1.5s, and still not dropped.
      await waitUntil(() => (plane.completeAttempts.get("r-1")?.length ?? 0) >= 6, "completion retries");
      assert.equal(plane.completions.has("r-1"), false);

      // Pending completion is mirrored to disk (without the run token).
      const pendingFile = path.join(base, "state", "sb-1", "completions", "r-1.json");
      assert.equal(fs.existsSync(pendingFile), true);
      assert.equal(fs.readFileSync(pendingFile, "utf8").includes("t-1"), false);

      // A redelivered START_RUN must not execute the run a second time.
      plane.send(start);

      // Outlast the 1s idle timeout: the daemon must neither idle out nor report itself idle.
      plane.heartbeats.length = 0;
      await new Promise((r) => setTimeout(r, 1400));
      assert.equal(exited, null, "daemon idled out while a completion was undelivered");
      assert.ok(plane.heartbeats.length > 0);
      assert.ok(
        plane.heartbeats.every((hb) => hb.activeRunIds.includes("r-1")),
        "heartbeats must keep reporting the run as active until its completion is delivered",
      );
      assert.equal(stageRuns, 1);

      // API task is back.
      plane.outage = false;
      await waitUntil(() => plane.completions.has("r-1"), "completion delivery after the outage");
      assert.equal(plane.completions.get("r-1")?.status, "COMPLETED");
      assert.equal(plane.completions.get("r-1")?.runId, "r-1");
      const attempts = plane.completeAttempts.get("r-1") ?? [];
      assert.ok(attempts.every((a) => a.auth === "Bearer t-1"));
      // Idempotent: every attempt carried the same payload.
      assert.ok(attempts.every((a) => JSON.stringify(a.body) === JSON.stringify(attempts[0]?.body)));
      await waitUntil(() => !fs.existsSync(pendingFile), "pending completion file removal");

      // Once delivered the run is no longer reported active and the normal idle timeout applies again.
      // A heartbeat sent just before the delivery was acknowledged can still arrive
      // afterwards, so wait for the reports to settle rather than checking them all.
      plane.heartbeats.length = 0;
      await waitUntil(
        () => plane.heartbeats.length >= 2 && plane.heartbeats.slice(-2).every((hb) => hb.activeRunIds.length === 0),
        "two consecutive idle heartbeats after delivery",
      );
      await waitUntil(() => exited !== null, "idle shutdown after delivery", 4000);
      assert.equal(exited, 0);
      assert.equal(stageRuns, 1);
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
      if (hadToken === undefined) delete process.env.SDLC_SANDBOX_TOKEN;
      else process.env.SDLC_SANDBOX_TOKEN = hadToken;
    }
  });

  it("a restarted daemon resends a completion left on disk using a freshly minted run token", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const cfg = makeConfig();
    const plane = await startFakeControlPlane(cfg, 1200);
    planes.push(plane);

    // What the previous daemon process left behind.
    const dir = path.join(base, "state", "sb-1", "completions");
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      runId: "r-old",
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      opencodeSessionId: null,
      durationMs: 5,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: null,
      changedFiles: [],
      artifacts: [],
      usage: null,
    };
    fs.writeFileSync(
      path.join(dir, "r-old.json"),
      JSON.stringify({
        version: 1,
        runId: "r-old",
        completeUrl: `${plane.origin}/internal/runs/r-old/complete`,
        enqueuedAt: Date.now(),
        payload,
      }),
    );

    const daemonAbort = new AbortController();
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: workspace,
      },
      baseDeps(base, daemonAbort.signal, {
        completion: { inlineWaitMs: 30, baseDelayMs: 5, maxDelayMs: 40 },
        executeStage: async () => ({ status: "FAILED", exitCode: 1, error: "must not run" }),
      }),
    );

    try {
      await waitUntil(() => plane.completions.has("r-old"), "restored completion delivery");
      assert.deepEqual(plane.completions.get("r-old"), payload);
      assert.deepEqual(plane.runTokenRefreshes, ["r-old"]);
      assert.deepEqual(
        plane.completeAttempts.get("r-old")?.map((a) => a.auth),
        ["Bearer fresh-r-old"],
      );
      await waitUntil(() => !fs.existsSync(path.join(dir, "r-old.json")), "pending file removal");
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
    }
  });

  it("watchdog aborts a run that exceeds its budget and evicts one that ignores the abort, so the daemon stops reporting it active", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const cfg = makeConfig();
    const plane = await startFakeControlPlane(cfg, 1200);
    planes.push(plane);

    const daemonAbort = new AbortController();
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: workspace,
      },
      baseDeps(base, daemonAbort.signal, {
        completion: { inlineWaitMs: 200, baseDelayMs: 5, maxDelayMs: 40 },
        watchdog: { computeMs: () => 60, graceMs: 60 },
        executeStage: (ctx) => {
          if (ctx.spec.runId === "r-slow") {
            // Well-behaved but too slow: unwinds when aborted.
            return new Promise((resolve) => {
              const onAbort = (): void => resolve({ status: "FAILED", exitCode: 1, error: "interrupted" });
              if (ctx.signal.aborted) return onAbort();
              ctx.signal.addEventListener("abort", onAbort, { once: true });
            });
          }
          // Stuck: never settles and ignores the abort signal.
          return new Promise(() => undefined);
        },
      }),
    );

    try {
      await Promise.race([plane.ready, daemonPromise.then(() => Promise.reject(new Error("daemon exited early")))]);

      plane.specs.set("r-slow", makeVerifySpec(plane, cfg, "r-slow"));
      plane.send({ type: "START_RUN", runId: "r-slow", runSpecUrl: `${plane.origin}/internal/runs/r-slow/spec`, runToken: "t-slow" });
      await waitUntil(() => plane.completions.has("r-slow"), "watchdog completion for the slow run");
      assert.equal(plane.completions.get("r-slow")?.status, "TIMED_OUT");
      assert.match(String(plane.completions.get("r-slow")?.error), /watchdog limit/);

      plane.specs.set("r-stuck", makeVerifySpec(plane, cfg, "r-stuck"));
      plane.send({ type: "START_RUN", runId: "r-stuck", runSpecUrl: `${plane.origin}/internal/runs/r-stuck/spec`, runToken: "t-stuck" });
      await waitUntil(
        () => plane.heartbeats.some((hb) => hb.activeRunIds.includes("r-stuck")),
        "stuck run to be reported active",
      );
      await waitUntil(() => plane.completions.has("r-stuck"), "eviction completion for the stuck run");
      assert.equal(plane.completions.get("r-stuck")?.status, "TIMED_OUT");
      assert.match(String(plane.completions.get("r-stuck")?.error), /did not stop within/);

      // The stuck entry is gone: the daemon no longer reports itself active.
      // A heartbeat sent just before the eviction completion was acknowledged can still
      // arrive afterwards, so wait for the reports to settle rather than checking them all.
      plane.heartbeats.length = 0;
      await waitUntil(
        () => plane.heartbeats.length >= 2 && plane.heartbeats.slice(-2).every((hb) => hb.activeRunIds.length === 0),
        "two consecutive idle heartbeats after eviction",
      );

      // Shutdown is not blocked by the run that never settled.
      plane.send({ type: "SHUTDOWN", reason: "test done", saveHandoff: false });
      const exitCode = await Promise.race([
        daemonPromise,
        new Promise<string>((r) => setTimeout(() => r("hung"), 3000)),
      ]);
      assert.equal(exitCode, 0);
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
    }
  });

  it("reports runs that end before their RunSpec loads, so the control plane does not keep them active", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const cfg = makeConfig();
    const plane = await startFakeControlPlane(cfg, 1200);
    planes.push(plane);
    let stageRuns = 0;
    const daemonAbort = new AbortController();
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: workspace,
      },
      baseDeps(base, daemonAbort.signal, {
        executeStage: async () => {
          stageRuns += 1;
          return { status: "COMPLETED", exitCode: 0, error: null };
        },
      }),
    );
    const start = (runId: string): void =>
      plane.send({ type: "START_RUN", runId, runSpecUrl: `${plane.origin}/internal/runs/${runId}/spec`, runToken: `t-${runId}` });

    try {
      await Promise.race([plane.ready, daemonPromise.then(() => Promise.reject(new Error("daemon exited early")))]);

      start("r-missing");
      await waitUntil(() => plane.completions.has("r-missing"), "completion for the run without a spec");
      assert.equal(plane.completions.get("r-missing")?.status, "FAILED");
      assert.match(String(plane.completions.get("r-missing")?.error), /Could not load the RunSpec: .*404/);
      assert.equal(plane.completeAttempts.get("r-missing")?.[0]?.auth, "Bearer t-r-missing");

      plane.rawSpecs.set("r-garbled", 'spec-secret-value {"broken');
      start("r-garbled");
      await waitUntil(() => plane.completions.has("r-garbled"), "completion for the run with a garbled spec");
      assert.equal(plane.completions.get("r-garbled")?.status, "FAILED");
      assert.doesNotMatch(String(plane.completions.get("r-garbled")?.error), /secret/);

      let openGate!: () => void;
      plane.specGate = new Promise((resolve) => (openGate = resolve));
      plane.specs.set("r-cancel", makeVerifySpec(plane, cfg, "r-cancel"));
      start("r-cancel");
      await waitUntil(() => plane.specRequests.includes("r-cancel"), "spec request");
      plane.send({ type: "RUN_CONTROL", runId: "r-cancel", kind: "CANCEL", message: "Changed my mind" });
      // Commands are handled in stream order: once this later run asks for its spec, the cancel has been applied.
      start("r-after");
      await waitUntil(() => plane.specRequests.includes("r-after"), "later command");
      // The spec response is still held back: a cancel does not wait for it.
      await waitUntil(() => plane.completions.has("r-cancel"), "completion for the cancelled run");
      openGate();
      assert.equal(plane.completions.get("r-cancel")?.status, "CANCELLED");
      assert.equal(plane.completions.get("r-cancel")?.error, "Changed my mind");
      assert.equal(stageRuns, 0);
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
    }
  });

  it("listens for shutdown while bootstrapping and stops without announcing itself ready", async () => {
    const base = makeTempDir();
    const plane = await startFakeControlPlane(makeConfig(), 1200);
    planes.push(plane);
    const listenersBefore = process.listenerCount("SIGTERM");
    const daemonAbort = new AbortController();
    let bootstrapping!: () => void;
    const inBootstrap = new Promise<void>((resolve) => (bootstrapping = resolve));
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: path.join(base, "workspace"),
      },
      baseDeps(base, daemonAbort.signal, {
        runPreflight: async (_runtime, _log, options) => {
          bootstrapping();
          const signal = options?.signal;
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("preflight interrupted")), { once: true });
          });
        },
      }),
    );
    await inBootstrap;
    assert.equal(process.listenerCount("SIGTERM"), listenersBefore + 1);
    daemonAbort.abort();
    const exitCode = await Promise.race([daemonPromise, new Promise<string>((r) => setTimeout(() => r("hung"), 2000))]);
    assert.equal(exitCode, 0);
    assert.equal(plane.readyAttempts, 0);
    assert.equal(process.listenerCount("SIGTERM"), listenersBefore);
  });

  it("does not clean up .opencode files in repoDir when a read-only stage finishes in a detached worktree", async () => {
    const base = makeTempDir();
    const workspace = path.join(base, "workspace");
    const agentDir = path.join(workspace, ".opencode", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const devAgentFile = path.join(agentDir, "sdlc-developer.md");
    fs.writeFileSync(devAgentFile, "---\ndescription: dev\n---\nPrompt\n", "utf8");

    const cfg = makeConfig();
    const plane = await startFakeControlPlane(cfg, 1200);
    planes.push(plane);

    const daemonAbort = new AbortController();
    const daemonPromise = runSandboxDaemon(
      {
        SDLC_SANDBOX_ID: "sb-1",
        SDLC_SANDBOX_SPEC_URL: `${plane.origin}/internal/sandboxes/sb-1/spec`,
        SDLC_SANDBOX_TOKEN: "sb-tok",
        SDLC_WORKSPACE_DIR: workspace,
      },
      baseDeps(base, daemonAbort.signal, {
        ensureDetachedWorktree: async ({ worktreePath }) => {
          fs.mkdirSync(worktreePath, { recursive: true });
          return "0000000000000000000000000000000000000000";
        },
        removeWorktree: async (_repo, worktreePath) => {
          fs.rmSync(worktreePath, { recursive: true, force: true });
        },
        executeStage: async (ctx) => {
          assert.notEqual(path.resolve(ctx.repoDir), path.resolve(workspace));
          return { status: "COMPLETED", exitCode: 0, error: null };
        },
      }),
    );

    try {
      await Promise.race([plane.ready, daemonPromise.then(() => Promise.reject(new Error("daemon exited early")))]);

      const reviewSpec: RunSpec = {
        ...makeVerifySpec(plane, cfg, "r-rev-ro"),
        stageId: "agent-review",
        stageKind: "AGENT_REVIEW",
        runKind: "REVIEWER",
        reviewerId: "frontend",
        agentPrompt: "Review the change",
      };
      plane.specs.set("r-rev-ro", reviewSpec);
      plane.send({
        type: "START_RUN",
        runId: "r-rev-ro",
        runSpecUrl: `${plane.origin}/internal/runs/r-rev-ro/spec`,
        runToken: "t-rev-ro",
      });
      await waitUntil(() => plane.completions.has("r-rev-ro"), "read-only review completion");
      assert.equal(plane.completions.get("r-rev-ro")?.status, "COMPLETED");
      assert.equal(fs.existsSync(devAgentFile), true, "read-only run must not delete .opencode files in repoDir");
    } finally {
      daemonAbort.abort();
      await Promise.race([daemonPromise, new Promise((r) => setTimeout(r, 1000))]);
    }
  });
});

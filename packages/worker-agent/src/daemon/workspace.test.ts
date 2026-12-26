import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProjectConfigV3Schema, type RunSpec, type SandboxBootstrapSpec } from "@sdlc-ai/shared";
import { SandboxWorkspace, type SandboxWorkspaceOptions } from "./workspace.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const signal = new AbortController().signal;

const config = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: { image: "node:22-alpine", resources: { cpu: 1, memoryMb: 1024 }, sidecars: [], env: {} },
  components: [{ id: "app", name: "App", paths: ["src/**"], setup: [{ name: "install", command: "npm ci" }] }],
  reviewers: [],
  pipeline: [
    { id: "development", name: "Dev", kind: "DEVELOPMENT", maxCheckFixLoops: 1 },
    { id: "human-review", name: "Human", kind: "HUMAN_REVIEW" },
  ],
  agent: { models: { developer: "opencode/big-pickle", fast: "opencode/big-pickle" } },
});

const bootstrap: SandboxBootstrapSpec = {
  sandboxId: "sb-1",
  taskId: "task-1",
  projectId: "proj-1",
  repo: { owner: "o", repo: "r", defaultBranch: "main", branchName: "task/1", headSha: SHA_A },
  config,
  sidecarSecrets: {},
  gitProxyUrl: "http://api.test/git",
  llmProxyUrl: "http://api.test/llm",
  streamUrl: "http://api.test/stream",
  readyUrl: "http://api.test/ready",
  heartbeatUrl: "http://api.test/heartbeat",
  tokenRefreshUrl: "http://api.test/refresh",
  runTokenRefreshUrlTemplate: "http://api.test/runs/:runId/refresh",
  idleTimeoutSec: 60,
};

const spec: RunSpec = {
  runId: "run-1",
  runKind: "DEVELOPER",
  taskId: "task-1",
  projectId: "proj-1",
  stageId: "development",
  stageKind: "DEVELOPMENT",
  stageVisit: 1,
  attempt: 1,
  repo: bootstrap.repo,
  task: { title: "T", description: "D", plan: null, pendingFeedback: null, pullRequestNumber: null, pullRequestUrl: null },
  config,
  gitProxyUrl: "http://api.test/git",
  llmProxyUrl: "http://api.test/llm",
  artifactUploadUrl: "http://api.test/artifacts",
  logUrl: "http://api.test/logs",
  completeUrl: "http://api.test/complete",
  controlUrl: "http://api.test/control",
  stateUrl: "http://api.test/state",
  agentPrompt: "Do work",
  resolvedSecrets: {},
  componentIds: ["app"],
  commandGateCommands: [],
  verifyComponentId: null,
  reviewerId: null,
  model: null,
};

function setup(overrides: Partial<SandboxWorkspaceOptions> = {}): { workspace: SandboxWorkspace; events: string[] } {
  const events: string[] = [];
  const workspace = new SandboxWorkspace({
    repoDir: "/workspace",
    cacheDir: "/cache",
    bootstrap,
    log: () => undefined,
    setupRepo: async () => {
      events.push("clone");
    },
    syncWorkspaceBranch: async () => SHA_A,
    getHeadSha: async () => SHA_A,
    runSetupCommands: async (_spec, _dir, components, _log, _signal, options) => {
      events.push(`setup ${components.map((c) => c.id).join(",")} skipGlobal=${options?.skipGlobalSetup}`);
    },
    tryRestoreWorkspaceHandoff: async () => ({ restored: false, setupComponentIds: [] }),
    saveWorkspaceHandoff: async ({ commitSha }) => {
      events.push(`save ${commitSha}`);
      return true;
    },
    ...overrides,
  });
  return { workspace, events };
}

describe("SandboxWorkspace", () => {
  it("installs a component's setup once and reports it as installed", async () => {
    const { workspace, events } = setup();
    await workspace.prepare("tok", signal);
    await workspace.prepareForRun(spec, "run-tok", () => undefined, signal);
    await workspace.prepareForRun(spec, "run-tok", () => undefined, signal);
    assert.deepEqual(events, ["clone", "setup app skipGlobal=false"]);
    assert.deepEqual(workspace.setupComponentIds, ["app"]);
  });

  it("skips the clone and already installed setup after restoring a handoff", async () => {
    const { workspace, events } = setup({
      tryRestoreWorkspaceHandoff: async () => ({ restored: true, setupComponentIds: ["app"] }),
    });
    await workspace.prepare("tok", signal);
    await workspace.prepareForRun(spec, "run-tok", () => undefined, signal);
    assert.deepEqual(events, []);
  });

  it("saves a handoff only for a new commit recorded by a run", async () => {
    const { workspace, events } = setup();
    await workspace.saveHandoff();
    workspace.recordCommit("not-a-sha");
    await workspace.saveHandoff();
    assert.deepEqual(events, []);

    workspace.recordCommit(SHA_B);
    assert.equal(workspace.headSha, SHA_B);
    await workspace.saveHandoff();
    await workspace.saveHandoff();
    assert.deepEqual(events, [`save ${SHA_B}`]);
  });

  it("serializes withLock callers and keeps going after one of them throws", async () => {
    const { workspace } = setup();
    const order: string[] = [];
    const first = workspace.withLock(async () => {
      order.push("first start");
      await new Promise((resolve) => setImmediate(resolve));
      order.push("first end");
      throw new Error("boom");
    });
    const second = workspace.withLock(async () => {
      order.push("second");
    });
    await assert.rejects(first, /boom/);
    await second;
    assert.deepEqual(order, ["first start", "first end", "second"]);
  });
});

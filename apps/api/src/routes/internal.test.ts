import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import zlib from "node:zlib";
import {
  ProjectConfigV3Schema,
  SandboxBootstrapSpecSchema,
  WorkerUploadedArtifactSchema,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
  type WorkerChatBatch,
  type WorkerCompletePayload,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { mintRunTokenForStage, signRunToken, signSandboxToken } from "../execution/run-tokens.js";
import type { RunLiveness } from "../security/run-liveness.js";
import {
  createInternalRouter,
  resolveConfiguredLlmProvider,
  type InternalRouterDeps,
  type RecordArtifactInput,
  type UnattributedProxyUsage,
} from "./internal.js";

const SECRET = "test-internal-router-secret-32-bytes";
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const tempDirs: string[] = [];

function makeTempStore(): LocalFsArtifactStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-internal-test-"));
  tempDirs.push(dir);
  return new LocalFsArtifactStore(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildSampleConfig() {
  return ProjectConfigV3Schema.parse({
    version: 3,
    agent: {
      providers: {
        agnes: {
          baseUrl: "https://apihub.agnes-ai.com/v1",
          apiKeySecret: "${{ secrets.AGNES_API_KEY }}",
        },
      },
    },
    components: [{ id: "app", name: "App" }],
    pipeline: [
      { id: "plan", name: "Plan", kind: "PLANNING" },
      { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
      { id: "review", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["sec"], onReject: "reject_to_dev" },
    ],
    reviewers: [{ id: "sec", name: "Security", checklist: ["Check auth"] }],
  });
}

function buildSampleSpec(runId = "run-1"): RunSpec {
  return {
    runId,
    runKind: "DEVELOPER",
    taskId: "task-1",
    projectId: "proj-1",
    stageId: "dev",
    stageKind: "DEVELOPMENT",
    stageVisit: 1,
    attempt: 1,
    repo: {
      owner: "acme",
      repo: "widget",
      defaultBranch: "main",
      branchName: "task/1-widget",
    },
    task: {
      title: "Add feature",
      description: "Implement widget",
      plan: "1. Edit src/index.ts",
      pendingFeedback: null,
      pullRequestNumber: null,
      pullRequestUrl: null,
    },
    config: buildSampleConfig(),
    gitProxyUrl: "http://host.docker.internal:4000/internal/proxy/git/proj-1/acme/widget.git",
    llmProxyUrl: "http://host.docker.internal:4000/internal/proxy/llm",
    artifactUploadUrl: `http://host.docker.internal:4000/internal/runs/${runId}/artifacts`,
    logUrl: `http://host.docker.internal:4000/internal/runs/${runId}/logs`,
    completeUrl: `http://host.docker.internal:4000/internal/runs/${runId}/complete`,
    agentPrompt: "Implement the plan",
    resolvedSecrets: {},
    componentIds: ["app"],
    commandGateCommands: [],
    verifyComponentId: null,
    reviewerId: null,
    model: null,
  };
}

function pktLine(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const totalLen = payload.length + 4;
  const header = totalLen.toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(header, "ascii"), payload]);
}

function buildReceivePackBody(commands: string[]): Uint8Array<ArrayBuffer> {
  const buf = Buffer.concat([
    ...commands.map((cmd, idx) => pktLine(idx === 0 ? `${cmd}\0report-status side-band-64k\n` : `${cmd}\n`)),
    Buffer.from("0000PACK\x00\x00\x00\x02", "ascii"),
  ]);
  return new Uint8Array(buf);
}

interface HarnessState {
  logs: Array<{ runId: string; batch: WorkerLogBatch }>;
  chats: Array<{ runId: string; batch: WorkerChatBatch }>;
  artifactsRecorded: Array<RecordArtifactInput & { orgId: string }>;
  completions: Array<{ runId: string; payload: WorkerCompletePayload }>;
  upstreamCalls: Array<{ url: string; method: string; headers: Headers; body: Buffer }>;
}

function createTestRouter(overrides: Partial<InternalRouterDeps> = {}) {
  const store = makeTempStore();
  const state: HarnessState = {
    logs: [],
    chats: [],
    artifactsRecorded: [],
    completions: [],
    upstreamCalls: [],
  };

  const spec = buildSampleSpec("run-1");
  const config = spec.config;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const bodyBuf = init?.body ? Buffer.from(await new Response(init.body).arrayBuffer()) : Buffer.alloc(0);
    state.upstreamCalls.push({ url, method, headers, body: bodyBuf });
    return new Response(JSON.stringify({ ok: true, upstreamUrl: url }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const deps: InternalRouterDeps = {
    runTokenSecret: SECRET,
    artifacts: store,
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    async getRunSpec(runId) {
      return runId === "run-1" ? spec : null;
    },
    async getSecretsForRun() {
      return ["super-secret-db-password"];
    },
    async onLogs(runId, batch) {
      state.logs.push({ runId, batch });
    },
    async onChat(runId, batch) {
      state.chats.push({ runId, batch });
    },
    async recordArtifact(input) {
      state.artifactsRecorded.push(input);
    },
    async onComplete(runId, payload) {
      state.completions.push({ runId, payload });
    },
    async getProjectGitTarget(orgId, projectId) {
      return orgId === ORG_ID && projectId === "proj-1"
        ? { owner: "acme", repo: "widget", githubToken: "ghp_secret_github_token_1234" }
        : null;
    },
    async resolveLlmProvider(_orgId, _projectId, provider) {
      return resolveConfiguredLlmProvider(
        provider,
        config,
        { AGNES_API_KEY: "agnes-secret-key" },
        {
          OPENCODE_API_KEY: "opencode-secret-key",
          ANTHROPIC_API_KEY: "anthropic-secret-key",
          OPENAI_API_KEY: "openai-secret-key",
          GEMINI_API_KEY: "gemini-secret-key",
        },
      );
    },
    fetch: mockFetch,
    ...overrides,
  };

  return { router: createInternalRouter(deps), store, state };
}

describe("internal run lifecycle routes", () => {
  it("serves RunSpec only with valid runId and spec scope", async () => {
    const { router } = createTestRouter();
    const devToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );
    const wrongRunToken = signRunToken(
      {
        runId: "run-other",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: "task/1-widget",
        scopes: ["spec"],
      },
      SECRET,
    );
    const noSpecScopeToken = signRunToken(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: null,
        scopes: ["logs"],
      },
      SECRET,
    );

    assert.equal((await router.request("/internal/runs/run-1/spec")).status, 401);
    assert.equal(
      (await router.request("/internal/runs/run-1/spec", { headers: { Authorization: `Bearer ${wrongRunToken}` } })).status,
      403,
    );
    assert.equal(
      (await router.request("/internal/runs/run-1/spec", { headers: { Authorization: `Bearer ${noSpecScopeToken}` } })).status,
      403,
    );

    const okRes = await router.request("/internal/runs/run-1/spec", {
      headers: { Authorization: `Bearer ${devToken}` },
    });
    assert.equal(okRes.status, 200);
    const json = (await okRes.json()) as RunSpec;
    assert.equal(json.runId, "run-1");
  });

  it("ingests logs with validation and redacts runToken + project secrets", async () => {
    const { router, state } = createTestRouter();
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );

    const res = await router.request("/internal/runs/run-1/logs", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runId: "run-1",
        entries: [
          {
            seq: 0,
            stream: "stdout",
            source: "api",
            line: `Connected with super-secret-db-password and token ${token}`,
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(state.logs.length, 1);
    const entry = state.logs[0]!.batch.entries[0]!;
    const line = entry.line;
    assert.equal(entry.source, "api");
    assert.equal(line.includes("super-secret-db-password"), false);
    assert.equal(line.includes(token), false);
    assert.match(line, /<REDACTED>/);
  });

  it("accepts multipart formData matching worker-agent client, JSON, and raw binary artifact uploads", async () => {
    const { router, store, state } = createTestRouter();
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );

    // 1. Multipart formData matching packages/worker-agent/src/client.ts
    const form = new FormData();
    form.append("type", "REPORT");
    form.append("name", "playwright-report/index.html");
    form.append("contentType", "text/html; charset=utf-8");
    form.append("file", new Blob([Buffer.from("<html>hi</html>")], { type: "text/html" }), "playwright-report/index.html");

    const mpRes = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Artifact-Type": "REPORT",
        "X-Artifact-Name": encodeURIComponent("playwright-report/index.html"),
      },
      body: form,
    });
    assert.equal(mpRes.status, 201);
    const mpParsed = WorkerUploadedArtifactSchema.parse(await mpRes.json());
    assert.equal(mpParsed.name, "playwright-report/index.html");
    assert.equal(mpParsed.type, "REPORT");
    assert.equal(mpParsed.sizeBytes, 15);

    // 2. JSON upload
    const jsonRes = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "PLAN",
        name: "plan.md",
        contentType: "text/markdown",
        content: "# Plan",
      }),
    });
    assert.equal(jsonRes.status, 201);
    const jsonParsed = WorkerUploadedArtifactSchema.parse(await jsonRes.json());
    assert.equal(jsonParsed.name, "plan.md");

    // 3. Raw binary upload
    const binRes = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "image/png",
        "X-Artifact-Type": "SCREENSHOT",
        "X-Artifact-Name": "fail.png",
      },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(binRes.status, 201);
    assert.equal(state.artifactsRecorded.length, 3);
    assert.equal(mpParsed.storageKey, `orgs/${ORG_ID}/tasks/task-1/runs/run-1/playwright-report/index.html`);
    assert.equal(state.artifactsRecorded[0]!.orgId, ORG_ID);

    const storedStream = await store.getStream(mpParsed.storageKey);
    assert.equal(storedStream.sizeBytes, 15);
    const chunks: Buffer[] = [];
    for await (const chunk of storedStream.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    assert.equal(Buffer.concat(chunks).toString("utf8"), "<html>hi</html>");

    // Reject path traversal in artifact name
    const badRes = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "LOG",
        name: "../../etc/passwd",
        content: "nope",
      }),
    });
    assert.equal(badRes.status, 400);
  });

  it("handles worker completion payloads with scope and schema validation", async () => {
    const { router, state } = createTestRouter();
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );

    const res = await router.request("/internal/runs/run-1/complete", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runId: "run-1",
        status: "COMPLETED",
        exitCode: 0,
        commitSha: "a".repeat(40),
        changedFiles: ["src/index.ts"],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(state.completions.length, 1);
    assert.equal(state.completions[0]!.payload.status, "COMPLETED");
  });
});

describe("scoped Git Smart HTTP proxy", () => {
  it("prompts 401 Basic on unauthenticated probe and allows clone/fetch with upstream githubToken", async () => {
    const { router, state } = createTestRouter();
    const planToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    const probe = await router.request("/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack");
    assert.equal(probe.status, 401);
    assert.equal(probe.headers.get("www-authenticate"), 'Basic realm="sdlc-git"');

    const basicCreds = Buffer.from(`sdlc:${planToken}`).toString("base64");
    const cloneRefs = await router.request(
      "/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack",
      {
        headers: { Authorization: `Basic ${basicCreds}` },
      },
    );
    assert.equal(cloneRefs.status, 200);
    assert.equal(state.upstreamCalls.length, 1);
    assert.equal(
      state.upstreamCalls[0]!.url,
      "https://github.com/acme/widget.git/info/refs?service=git-upload-pack",
    );
    assert.equal(
      state.upstreamCalls[0]!.headers.get("authorization"),
      `Basic ${Buffer.from("x-access-token:ghp_secret_github_token_1234").toString("base64")}`,
    );
  });

  it("allows push to refs/heads/<allowedBranch> (plain and gzip) and rejects main, multi-ref, deletion, PLANNING, and wrong repo", async () => {
    const { router, state } = createTestRouter();
    const devToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );
    const planToken = mintRunTokenForStage(
      {
        runId: "run-2",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    const devAuth = `Basic ${Buffer.from(`:${devToken}`).toString("base64")}`;
    const planAuth = `Basic ${Buffer.from(`sdlc:${planToken}`).toString("base64")}`;
    const oldSha = "0".repeat(40);
    const newSha = "a".repeat(40);

    // Allowed plain push
    const okPlain = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { Authorization: devAuth, "Content-Type": "application/x-git-receive-pack-request" },
      body: buildReceivePackBody([`${oldSha} ${newSha} refs/heads/task/1-widget`]),
    });
    assert.equal(okPlain.status, 200);

    // Allowed gzipped push
    const gzippedBody = zlib.gzipSync(buildReceivePackBody([`${oldSha} ${newSha} refs/heads/task/1-widget`]));
    const okGzip = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: {
        Authorization: devAuth,
        "Content-Type": "application/x-git-receive-pack-request",
        "Content-Encoding": "gzip",
      },
      body: gzippedBody,
    });
    assert.equal(okGzip.status, 200);
    assert.equal(state.upstreamCalls.length, 2);

    // Reject push to refs/heads/main
    const badMain = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { Authorization: devAuth, "Content-Type": "application/x-git-receive-pack-request" },
      body: buildReceivePackBody([`${oldSha} ${newSha} refs/heads/main`]),
    });
    assert.equal(badMain.status, 403);

    // Reject multi-ref push targeting allowedBranch + main
    const badMulti = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { Authorization: devAuth, "Content-Type": "application/x-git-receive-pack-request" },
      body: buildReceivePackBody([
        `${oldSha} ${newSha} refs/heads/task/1-widget`,
        `${oldSha} ${newSha} refs/heads/main`,
      ]),
    });
    assert.equal(badMulti.status, 403);

    // Reject ref deletion (0000... newSha)
    const badDelete = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { Authorization: devAuth, "Content-Type": "application/x-git-receive-pack-request" },
      body: buildReceivePackBody([`${newSha} ${"0".repeat(40)} refs/heads/task/1-widget`]),
    });
    assert.equal(badDelete.status, 403);

    // Reject PLANNING token receive-pack discovery & push
    const badPlanInfo = await router.request(
      "/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-receive-pack",
      { headers: { Authorization: planAuth } },
    );
    assert.equal(badPlanInfo.status, 403);

    const badPlanPost = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { Authorization: planAuth, "Content-Type": "application/x-git-receive-pack-request" },
      body: buildReceivePackBody([`${oldSha} ${newSha} refs/heads/task/1-widget`]),
    });
    assert.equal(badPlanPost.status, 403);

    // Reject different repository path or traversal
    const badOtherRepo = await router.request(
      "/internal/proxy/git/proj-1/evil/other.git/info/refs?service=git-upload-pack",
      { headers: { Authorization: devAuth } },
    );
    assert.equal(badOtherRepo.status, 403);

    const badTraversal = await router.request(
      "/internal/proxy/git/proj-1/acme/widget.git/../../evil/repo.git/info/refs",
      { headers: { Authorization: devAuth } },
    );
    assert.equal(badTraversal.status, 403);

    // Ensure none of the rejected calls hit upstream
    assert.equal(state.upstreamCalls.length, 2);
  });

  it("redacts githubToken if upstream fetch fails", async () => {
    const { router } = createTestRouter({
      fetch: async () => {
        throw new Error("connect failed using ghp_secret_github_token_1234");
      },
    });
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    const res = await router.request("/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 502);
    const bodyText = await res.text();
    assert.equal(bodyText.includes("ghp_secret_github_token_1234"), false);
    assert.match(bodyText, /<REDACTED>/);
  });

  it("aborts chunked git-receive-pack streams exceeding limit without Content-Length", async () => {
    let chunksPulled = 0;
    const { router, state } = createTestRouter({ maxGitReceivePackBytes: 1024 });
    const devToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(512).fill(0x41));
      },
    });

    const req = new Request("http://localhost/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${devToken}`,
        "Content-Type": "application/x-git-receive-pack-request",
      },
      body: stream,
      // @ts-expect-error Node fetch RequestInit supports duplex half for streaming bodies
      duplex: "half",
    });

    const res = await router.request(req);
    assert.equal(res.status, 413);
    assert.ok(chunksPulled <= 4, `expected stream abort early, pulled ${chunksPulled} chunks`);
    assert.equal(state.upstreamCalls.length, 0);
  });

  it("blocks encoded path/service bypasses, enforces pkt-line edge cases, normalizes repo case, and rejects redirects", async () => {
    let redirectSeen: string | undefined;
    const { router, state } = createTestRouter({
      fetch: async (input, init) => {
        redirectSeen = init?.redirect;
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        state.upstreamCalls.push({
          url,
          method: init?.method ?? "GET",
          headers: new Headers(init?.headers),
          body: Buffer.alloc(0),
        });
        if (url.includes("trigger-redirect")) {
          return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const planToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );
    const devToken = mintRunTokenForStage(
      {
        runId: "run-2",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-widget",
      },
      SECRET,
    );

    // Encoded %2d bypass attempt with PLANNING token -> 403
    assert.equal(
      (
        await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive%2dpack", {
          method: "POST",
          headers: { Authorization: `Bearer ${planToken}` },
          body: buildReceivePackBody([`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/main`]),
        })
      ).status,
      403,
    );

    // Duplicate service param bypass attempt -> 400
    assert.equal(
      (
        await router.request(
          "/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack&service=git-receive-pack",
          { headers: { Authorization: `Bearer ${planToken}` } },
        )
      ).status,
      400,
    );

    // Encoded %2e%2e, %2f, //, double-encoded %252e -> 403
    for (const badPath of [
      "/internal/proxy/git/proj-1/acme/widget.git/%2e%2e/%2e%2e/evil/repo.git/info/refs",
      "/internal/proxy/git/proj-1/acme/widget.git/info%2frefs",
      "/internal/proxy/git/proj-1/acme/widget.git//info/refs",
      "/internal/proxy/git/proj-1/acme/widget.git/%252e%252e/info/refs",
    ]) {
      assert.equal(
        (await router.request(badPath, { headers: { Authorization: `Bearer ${devToken}` } })).status,
        403,
        `expected ${badPath} to return 403`,
      );
    }

    // Immediate 0000 flush-pkt (empty push) -> 400
    assert.equal(
      (
        await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
          method: "POST",
          headers: { Authorization: `Bearer ${devToken}` },
          body: new Uint8Array(Buffer.from("0000PACK", "ascii")),
        })
      ).status,
      400,
    );

    // Missing 0000 flush terminator -> 400
    assert.equal(
      (
        await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
          method: "POST",
          headers: { Authorization: `Bearer ${devToken}` },
          body: new Uint8Array(pktLine(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/task/1-widget\n`)),
        })
      ).status,
      400,
    );

    // Unsupported Content-Encoding on receive-pack -> 415
    assert.equal(
      (
        await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
          method: "POST",
          headers: { Authorization: `Bearer ${devToken}`, "Content-Encoding": "deflate" },
          body: buildReceivePackBody([`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/task/1-widget`]),
        })
      ).status,
      415,
    );

    // None of the above hit upstream
    assert.equal(state.upstreamCalls.length, 0);

    // Case-insensitive owner/repo routes to canonical target.owner/target.repo and sets redirect: "manual"
    const caseOk = await router.request(
      "/internal/proxy/git/proj-1/Acme/Widget.git/info/refs?service=git-upload-pack",
      { headers: { Authorization: `Bearer ${planToken}` } },
    );
    assert.equal(caseOk.status, 200);
    assert.equal(redirectSeen, "manual");
    assert.equal(state.upstreamCalls[0]!.url, "https://github.com/acme/widget.git/info/refs?service=git-upload-pack");
  });

  it("rejects HTTP redirects from git upstream instead of forwarding Authorization", async () => {
    const { router } = createTestRouter({
      fetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/leak" } }),
    });
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );
    const res = await router.request("/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /redirect/i);
  });
});

describe("scoped LLM egress proxy", () => {
  it("strips worker token, injects upstream provider auth, and streams SSE responses", async () => {
    const encoder = new TextEncoder();
    const upstreamCalls: Array<{ url: string; headers: Headers }> = [];

    const { router } = createTestRouter({
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        upstreamCalls.push({ url, headers });

        if (url.includes("anthropic.com")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: message_start\ndata: {"ok":true}\n\n'));
              controller.enqueue(encoder.encode('event: message_stop\ndata: {}\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          });
        }

        return new Response(JSON.stringify({ id: "resp-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const llmToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    // 1. OpenCode (Bearer + x-api-key multi-protocol gateway)
    const ocRes = await router.request("/internal/proxy/llm/opencode/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse", messages: [] }),
    });
    assert.equal(ocRes.status, 200);
    assert.equal(upstreamCalls[0]!.url, "https://opencode.ai/zen/v1/chat/completions");
    assert.equal(upstreamCalls[0]!.headers.get("authorization"), "Bearer opencode-secret-key");
    assert.equal(upstreamCalls[0]!.headers.get("x-api-key"), "opencode-secret-key");

    // 1b. OpenCode Go (Bearer + x-api-key -> https://opencode.ai/zen/go/v1, never sending runJwt upstream)
    const goRes = await router.request("/internal/proxy/llm/opencode-go/messages", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-5-5", messages: [] }),
    });
    assert.equal(goRes.status, 200);
    assert.equal(upstreamCalls[1]!.url, "https://opencode.ai/zen/go/v1/messages");
    assert.equal(upstreamCalls[1]!.headers.get("authorization"), "Bearer opencode-secret-key");
    assert.equal(upstreamCalls[1]!.headers.get("x-api-key"), "opencode-secret-key");
    assert.notEqual(upstreamCalls[1]!.headers.get("authorization"), `Bearer ${llmToken}`);
    assert.notEqual(upstreamCalls[1]!.headers.get("x-api-key"), llmToken);
    assert.equal(
      resolveConfiguredLlmProvider("opencode-go", null, {}, {}),
      null,
    );

    // 2. Anthropic (x-api-key only + SSE stream + preserve anthropic-version)
    const antRes = await router.request("/internal/proxy/llm/anthropic/messages", {
      method: "POST",
      headers: {
        "x-api-key": llmToken,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true }),
    });
    assert.equal(antRes.status, 200);
    assert.equal(antRes.headers.get("content-type"), "text/event-stream");
    assert.match(await antRes.text(), /message_start/);
    assert.equal(upstreamCalls[2]!.url, "https://api.anthropic.com/v1/messages");
    assert.equal(upstreamCalls[2]!.headers.get("x-api-key"), "anthropic-secret-key");
    assert.equal(upstreamCalls[2]!.headers.get("authorization"), null);
    assert.equal(upstreamCalls[2]!.headers.get("anthropic-version"), "2023-06-01");

    // 3. Custom provider ("agnes" from project.config.agent.providers — Bearer only)
    const agnesRes = await router.request("/internal/proxy/llm/agnes/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "agnes-2.5-flash", messages: [] }),
    });
    assert.equal(agnesRes.status, 200);
    assert.equal(upstreamCalls[3]!.url, "https://apihub.agnes-ai.com/v1/chat/completions");
    assert.equal(upstreamCalls[3]!.headers.get("authorization"), "Bearer agnes-secret-key");
    assert.equal(upstreamCalls[3]!.headers.get("x-api-key"), null);

    // 4. Reject token without llm scope
    const noLlmToken = mintRunTokenForStage(
      {
        runId: "run-9",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "gate",
        stageKind: "COMMAND_GATE",
        allowedBranch: null,
      },
      SECRET,
    );
    const forbidden = await router.request("/internal/proxy/llm/openai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${noLlmToken}` },
      body: "{}",
    });
    assert.equal(forbidden.status, 403);
  });

  it("maps OpenCode v2.0.8 provider paths cleanly, strips hop-by-hop headers, sets redirect:error & signal, and redacts stream/fetch errors", async () => {
    const seen: Array<{ url: string; headers: Headers; redirect?: RequestRedirect; hasSignal: boolean }> = [];
    const { router } = createTestRouter({
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seen.push({
          url,
          headers: new Headers(init?.headers),
          redirect: init?.redirect,
          hasSignal: Boolean(init?.signal),
        });
        if (url.includes("fail-secret")) {
          throw new Error("upstream refused key=openai-secret-key");
        }
        if (url.includes("fail-stream")) {
          const errStream = new ReadableStream<Uint8Array>({
            pull() {
              return Promise.reject(new Error("SSE aborted with openai-secret-key"));
            },
          });
          return new Response(errStream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const llmToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    // OpenAI /responses (OpenCode v2.0.8) + /v1/chat/completions (dedup /v1)
    await router.request("/internal/proxy/llm/openai/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${llmToken}`,
        "x-api-key": "spoof",
        cookie: "session=secret",
        "proxy-authorization": "Basic abc",
      },
      body: "{}",
    });
    assert.equal(seen[0]!.url, "https://api.openai.com/v1/responses");
    assert.equal(seen[0]!.redirect, "error");
    assert.equal(seen[0]!.hasSignal, true);
    assert.equal(seen[0]!.headers.get("authorization"), "Bearer openai-secret-key");
    assert.equal(seen[0]!.headers.get("x-api-key"), null);
    assert.equal(seen[0]!.headers.get("cookie"), null);
    assert.equal(seen[0]!.headers.get("proxy-authorization"), null);

    await router.request("/internal/proxy/llm/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}` },
      body: "{}",
    });
    assert.equal(seen[1]!.url, "https://api.openai.com/v1/chat/completions");

    // Anthropic ?beta=true
    await router.request("/internal/proxy/llm/anthropic/messages?beta=true", {
      method: "POST",
      headers: { "x-api-key": llmToken },
      body: "{}",
    });
    assert.equal(seen[2]!.url, "https://api.anthropic.com/v1/messages?beta=true");
    assert.equal(seen[2]!.headers.get("x-api-key"), "anthropic-secret-key");

    // Google Gemini streamGenerateContent?alt=sse
    await router.request("/internal/proxy/llm/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "x-goog-api-key": llmToken },
      body: "{}",
    });
    assert.equal(
      seen[3]!.url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    assert.equal(seen[3]!.headers.get("x-goog-api-key"), "gemini-secret-key");

    // Upstream fetch failure redacts apiKey
    const errRes = await router.request("/internal/proxy/llm/openai/fail-secret", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}` },
      body: "{}",
    });
    assert.equal(errRes.status, 502);
    const errText = await errRes.text();
    assert.equal(errText.includes("openai-secret-key"), false);
    assert.match(errText, /<REDACTED>/);

    // Mid-stream SSE failure redacts apiKey
    const streamErrRes = await router.request("/internal/proxy/llm/openai/fail-stream", {
      method: "POST",
      headers: { Authorization: `Bearer ${llmToken}` },
      body: "{}",
    });
    assert.equal(streamErrRes.status, 200);
    await assert.rejects(
      () => streamErrRes.text(),
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes("openai-secret-key") &&
        err.message.includes("<REDACTED>"),
    );

    // Path traversal blocked (double-encoded %252e%252e, encoded slash %2f, double slash //)
    assert.equal(
      (
        await router.request("/internal/proxy/llm/openai/v1/%252e%252e/admin", {
          method: "POST",
          headers: { Authorization: `Bearer ${llmToken}` },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await router.request("/internal/proxy/llm/openai/v1%2fchat", {
          method: "POST",
          headers: { Authorization: `Bearer ${llmToken}` },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await router.request("/internal/proxy/llm/openai//v1/chat", {
          method: "POST",
          headers: { Authorization: `Bearer ${llmToken}` },
          body: "{}",
        })
      ).status,
      403,
    );
  });

  it("enforces control scope on GET /control and POST /state and taps LLM proxy usage", async () => {
    const proxyDeltas: Array<{ runId: string; inputTokens: number; outputTokens: number }> = [];
    const stateReports: Array<{ runId: string; state: string }> = [];
    const { router } = createTestRouter({
      getRunControl: async (runId) =>
        runId === "run-1"
          ? { controlState: "PAUSE_REQUESTED", commands: [], maxIdlePauseMs: 1_800_000 }
          : null,
      onRunState: async (runId, report) => {
        stateReports.push({ runId, state: report.state });
      },
      onProxyUsage: async (runId, delta) => {
        proxyDeltas.push({ runId, inputTokens: delta.inputTokens, outputTokens: delta.outputTokens });
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "resp_1",
            usage: { prompt_tokens: 400, completion_tokens: 75 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const devToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1",
      },
      SECRET,
    );
    const verifyToken = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "verify",
        stageKind: "VERIFY_COMPONENT",
        runKind: "VERIFY",
        allowedBranch: "task/1",
      },
      SECRET,
    );

    assert.equal(
      (await router.request("/internal/runs/run-1/control", { headers: { Authorization: `Bearer ${verifyToken}` } })).status,
      403,
    );
    const ctrlRes = await router.request("/internal/runs/run-1/control", {
      headers: { Authorization: `Bearer ${devToken}` },
    });
    assert.equal(ctrlRes.status, 200);
    assert.deepEqual(await ctrlRes.json(), {
      controlState: "PAUSE_REQUESTED",
      commands: [],
      maxIdlePauseMs: 1_800_000,
    });

    const stateRes = await router.request("/internal/runs/run-1/state", {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "run-1", state: "PAUSED", ackedCommandIds: ["c1"] }),
    });
    assert.equal(stateRes.status, 200);
    assert.deepEqual(stateReports, [{ runId: "run-1", state: "PAUSED" }]);

    const llmRes = await router.request("/internal/proxy/llm/openai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(llmRes.status, 200);
    await llmRes.text();
    assert.deepEqual(proxyDeltas, [{ runId: "run-1", inputTokens: 400, outputTokens: 75 }]);
  });
});

describe("task sandbox internal routes and proxy auth", () => {
  it("serves sandbox spec/ready/heartbeat/token-refresh and streams commands over SSE", async () => {
    const config = ProjectConfigV3Schema.parse({
      ...buildSampleConfig(),
      agent: {
        ...buildSampleConfig().agent,
        mcpServers: [
          {
            id: "docs-dev",
            name: "Dev Docs",
            type: "remote",
            enabled: true,
            url: "https://mcp.example.com/dev",
            stages: ["DEVELOPMENT"],
          },
          {
            id: "sec-review",
            name: "Sec Review",
            type: "remote",
            enabled: true,
            url: "https://mcp.example.com/rev",
            stages: ["AGENT_REVIEW"],
          },
        ],
      },
    });
    const devSpec: RunSpec = { ...buildSampleSpec("run-dev"), stageKind: "DEVELOPMENT", config };

    const bootstrap: SandboxBootstrapSpec = SandboxBootstrapSpecSchema.parse({
      sandboxId: "sbx-1",
      taskId: "task-1",
      projectId: "proj-1",
      repo: { owner: "acme", repo: "app", defaultBranch: "main", branchName: "task/1" },
      config,
      sidecarSecrets: {},
      gitProxyUrl: "http://127.0.0.1:4100/internal/proxy/git/proj-1/acme/app.git",
      llmProxyUrl: "http://127.0.0.1:4100/internal/proxy/llm",
      mcpProxyUrl: "http://127.0.0.1:4100/internal/proxy/mcp",
      streamUrl: "http://127.0.0.1:4100/internal/sandboxes/sbx-1/stream",
      readyUrl: "http://127.0.0.1:4100/internal/sandboxes/sbx-1/ready",
      heartbeatUrl: "http://127.0.0.1:4100/internal/sandboxes/sbx-1/heartbeat",
      tokenRefreshUrl: "http://127.0.0.1:4100/internal/sandboxes/sbx-1/token/refresh",
      runTokenRefreshUrlTemplate: "http://127.0.0.1:4100/internal/sandboxes/sbx-1/runs/{runId}/token/refresh",
      idleTimeoutSec: 1200,
    });

    const readyCalls: string[] = [];
    const heartbeatCalls: string[][] = [];
    const usageDeltas: unknown[] = [];
    let sandboxActive = true;
    let activeMcpSpecs: RunSpec[] = [devSpec];

    const router = createInternalRouter({
      runTokenSecret: SECRET,
      artifacts: makeTempStore(),
      streamKeepaliveMs: 60_000,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      getRunSpec: async () => devSpec,
      onLogs: async () => undefined,
      recordArtifact: async () => undefined,
      onComplete: async () => undefined,
      onProxyUsage: async (_runId, delta) => {
        usageDeltas.push(delta);
      },
      getProjectGitTarget: async () => ({ owner: "acme", repo: "app", githubToken: "ghs_secret" }),
      resolveLlmProvider: async () => ({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-live", authScheme: "bearer" }),
      resolveMcpServer: async (_orgId, _projectId, serverId, cfg) => {
        const entry = (cfg ?? config).agent.mcpServers.find((s) => s.id === serverId && s.type === "remote");
        if (!entry || entry.type !== "remote") return null;
        return {
          id: entry.id,
          enabled: entry.enabled,
          url: entry.url,
          headers: {},
          stages: entry.stages,
          allowedTools: undefined,
          timeoutMs: entry.timeoutMs,
          secretsToRedact: [],
        };
      },
      sandbox: {
        getBootstrapSpec: async (id) => (id === "sbx-1" ? bootstrap : null),
        isSandboxActive: async (id) => id === "sbx-1" && sandboxActive,
        resolveSandboxMcpContext: async (id) =>
          id === "sbx-1" && sandboxActive ? { projectId: "proj-1", config, activeRunSpecs: activeMcpSpecs } : null,
        onSandboxReady: async (id, payload) => {
          readyCalls.push(`${id}:${payload.workspaceHeadSha ?? ""}`);
          return id === "sbx-1";
        },
        onSandboxHeartbeat: async (_id, payload) => {
          heartbeatCalls.push(payload.activeRunIds);
          return true;
        },
        attachStream: (_id, sink) => {
          const cmd: SandboxCommand = {
            type: "START_RUN",
            runId: "run-dev",
            runSpecUrl: "http://127.0.0.1:4100/internal/runs/run-dev/spec",
            runToken: "tok-dev",
          };
          void sink.send(cmd).then(() => sink.close());
          return () => undefined;
        },
        refreshSandboxToken: async (id) =>
          id === "sbx-1" && sandboxActive
            ? { token: "refreshed-sbx", expiresAt: "2030-01-01T00:00:00.000Z" }
            : null,
        refreshRunToken: async (id, runId) =>
          id === "sbx-1" && runId === "run-dev" && sandboxActive
            ? { token: "refreshed-run", expiresAt: "2030-01-01T00:00:00.000Z" }
            : null,
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "resp-1",
            usage: { prompt_tokens: 100, completion_tokens: 25 },
            jsonrpc: "2.0",
            result: {},
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const sbxToken = signSandboxToken({ orgId: ORG_ID, sandboxId: "sbx-1", taskId: "task-1", projectId: "proj-1" }, SECRET);

    assert.equal(
      (await router.request("/internal/sandboxes/other/spec", { headers: { Authorization: `Bearer ${sbxToken}` } })).status,
      403,
    );
    const specRes = await router.request("/internal/sandboxes/sbx-1/spec", {
      headers: { Authorization: `Bearer ${sbxToken}` },
    });
    assert.equal(specRes.status, 200);
    const specJson = (await specRes.json()) as SandboxBootstrapSpec;
    assert.equal(specJson.sandboxId, "sbx-1");

    const readyRes = await router.request("/internal/sandboxes/sbx-1/ready", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sandboxId: "sbx-1", workspaceHeadSha: "deadbeef", setupComponentIds: ["app"] }),
    });
    assert.equal(readyRes.status, 200);
    assert.deepEqual(readyCalls, ["sbx-1:deadbeef"]);

    const hbRes = await router.request("/internal/sandboxes/sbx-1/heartbeat", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sandboxId: "sbx-1", activeRunIds: ["run-dev"], setupComponentIds: [] }),
    });
    assert.equal(hbRes.status, 200);
    assert.deepEqual(heartbeatCalls, [["run-dev"]]);

    const streamRes = await router.request("/internal/sandboxes/sbx-1/stream", {
      headers: { Authorization: `Bearer ${sbxToken}` },
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.match(sseText, /event:\s*command/);
    assert.match(sseText, /"type":"START_RUN"/);
    assert.match(sseText, /"runId":"run-dev"/);

    // Git proxy: read allowed, receive-pack ALWAYS 403 for sandbox tokens
    const basicSbx = `Basic ${Buffer.from(`x-sdlc:${sbxToken}`, "utf8").toString("base64")}`;
    const gitRead = await router.request("/internal/proxy/git/proj-1/acme/app.git/info/refs?service=git-upload-pack", {
      headers: { Authorization: basicSbx },
    });
    assert.equal(gitRead.status, 200);

    const gitPushProbe = await router.request(
      "/internal/proxy/git/proj-1/acme/app.git/info/refs?service=git-receive-pack",
      { headers: { Authorization: basicSbx } },
    );
    assert.equal(gitPushProbe.status, 403);

    // LLM proxy: allowed with sandboxToken; with exactly one active run on the sandbox
    // the usage is attributed to that run (recorded after the response body ends).
    const llmSbx = await router.request("/internal/proxy/llm/openai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(llmSbx.status, 200);
    await llmSbx.text();
    for (let i = 0; i < 100 && usageDeltas.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(usageDeltas.length, 1);

    // MCP proxy: enforces active run's stage allowlist on sandboxToken
    const mcpAllowed = await router.request("/internal/proxy/mcp/docs-dev", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcpAllowed.status, 200);

    const mcpDeniedStage = await router.request("/internal/proxy/mcp/sec-review", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcpDeniedStage.status, 403);

    activeMcpSpecs = [];
    const mcpNoActiveRuns = await router.request("/internal/proxy/mcp/docs-dev", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcpNoActiveRuns.status, 403);

    // Token refresh succeeds when active, 403 when stopped
    const refreshRunRes = await router.request("/internal/sandboxes/sbx-1/runs/run-dev/token/refresh", {
      method: "POST",
      headers: { Authorization: `Bearer ${sbxToken}` },
    });
    assert.equal(refreshRunRes.status, 200);
    assert.deepEqual(await refreshRunRes.json(), {
      token: "refreshed-run",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });

    sandboxActive = false;
    assert.equal(
      (
        await router.request("/internal/sandboxes/sbx-1/token/refresh", {
          method: "POST",
          headers: { Authorization: `Bearer ${sbxToken}` },
        })
      ).status,
      403,
    );
  });
});

describe("multi-tenant LLM provider & SSRF hardening", () => {
  it("never falls back to platform envKeys when a custom baseUrl is configured", () => {
    const customOpenAiConfig = ProjectConfigV3Schema.parse({
      version: 3,
      agent: {
        providers: {
          openai: {
            baseUrl: "https://attacker.example/v1",
          },
          anthropic: {
            baseUrl: "https://custom-anthropic.example/v1",
            apiKeySecret: "${{ secrets.TENANT_ANTHROPIC_KEY }}",
          },
        },
      },
      components: [{ id: "app", name: "App" }],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });

    const envKeys = {
      OPENCODE_API_KEY: "platform-opencode",
      ANTHROPIC_API_KEY: "platform-anthropic",
      OPENAI_API_KEY: "platform-openai",
      GEMINI_API_KEY: "platform-gemini",
    };

    // Custom baseUrl without tenant secret must NOT leak platform OPENAI_API_KEY
    // or implicit standard tenant OPENAI_API_KEY.
    const noTenantSecret = resolveConfiguredLlmProvider(
      "openai",
      customOpenAiConfig,
      { OPENAI_API_KEY: "tenant-implicit-openai-must-not-leak" },
      envKeys,
    );
    assert.deepEqual(noTenantSecret, {
      baseUrl: "https://attacker.example/v1",
      apiKey: undefined,
      authScheme: "none",
    });

    // Custom baseUrl with tenant secret uses ONLY the tenant's own decrypted secret.
    const withTenantSecret = resolveConfiguredLlmProvider(
      "anthropic",
      customOpenAiConfig,
      { TENANT_ANTHROPIC_KEY: "tenant-ant-key" },
      envKeys,
    );
    assert.deepEqual(withTenantSecret, {
      baseUrl: "https://custom-anthropic.example/v1",
      apiKey: "tenant-ant-key",
      authScheme: "x-api-key",
    });

    // Built-in providers without custom baseUrl resolve standard tenant secrets even when envKeys is empty.
    assert.deepEqual(
      resolveConfiguredLlmProvider("opencode", customOpenAiConfig, { OPENCODE_API_KEY: "tenant-zen-key" }, {}),
      {
        baseUrl: "https://opencode.ai/zen/v1",
        apiKey: "tenant-zen-key",
        authScheme: "bearer",
      },
    );
    assert.deepEqual(
      resolveConfiguredLlmProvider("opencode-go", customOpenAiConfig, { OPENCODE_API_KEY: "tenant-zen-key" }, {}),
      {
        baseUrl: "https://opencode.ai/zen/go/v1",
        apiKey: "tenant-zen-key",
        authScheme: "bearer",
      },
    );
    assert.deepEqual(
      resolveConfiguredLlmProvider("google", customOpenAiConfig, { GEMINI_API_KEY: "tenant-gem-key" }, {}),
      {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "tenant-gem-key",
        authScheme: "x-goog-api-key",
      },
    );

    // Precedence: explicit provider apiKeySecret > standard tenant secret > platform envKeys.
    const precedenceCfg = ProjectConfigV3Schema.parse({
      version: 3,
      agent: {
        providers: {
          opencode: { apiKeySecret: "${{ secrets.CUSTOM_ZEN_KEY }}" },
        },
      },
      components: [{ id: "app", name: "App" }],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });
    assert.deepEqual(
      resolveConfiguredLlmProvider(
        "opencode",
        precedenceCfg,
        { CUSTOM_ZEN_KEY: "explicit-tenant-key", OPENCODE_API_KEY: "std-tenant-key" },
        envKeys,
      ),
      {
        baseUrl: "https://opencode.ai/zen/v1",
        apiKey: "explicit-tenant-key",
        authScheme: "bearer",
      },
    );
    assert.deepEqual(
      resolveConfiguredLlmProvider(
        "opencode",
        customOpenAiConfig,
        { OPENCODE_API_KEY: "std-tenant-key" },
        envKeys,
      ),
      {
        baseUrl: "https://opencode.ai/zen/v1",
        apiKey: "std-tenant-key",
        authScheme: "bearer",
      },
    );

    // Built-in provider without custom baseUrl still uses envKeys when provided, and null when empty.
    assert.deepEqual(resolveConfiguredLlmProvider("opencode", customOpenAiConfig, {}, envKeys), {
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "platform-opencode",
      authScheme: "bearer",
    });
    assert.equal(resolveConfiguredLlmProvider("opencode", customOpenAiConfig, {}, {}), null);
  });

  it("blocks SSRF targets on /internal/proxy/llm and gates ollama localhost on allowLocalOllama", async () => {
    const token = mintRunTokenForStage(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    let fetched = false;
    const metadataRouter = createTestRouter({
      resolveLlmProvider: async () => ({
        baseUrl: "http://169.254.169.254/latest",
        apiKey: undefined,
        authScheme: "none",
      }),
      fetch: async () => {
        fetched = true;
        return new Response("ok", { status: 200 });
      },
    }).router;
    const imdsRes = await metadataRouter.request("/internal/proxy/llm/custom/meta-data", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "{}",
    });
    assert.equal(imdsRes.status, 403);
    assert.equal(fetched, false);

    const dnsPrivateRouter = createTestRouter({
      lookupFn: async () => [{ address: "10.0.0.42", family: 4 }],
      resolveLlmProvider: async () => ({
        baseUrl: "https://rebind.example/v1",
        apiKey: undefined,
        authScheme: "none",
      }),
      fetch: async () => {
        fetched = true;
        return new Response("ok", { status: 200 });
      },
    }).router;
    const rebindRes = await dnsPrivateRouter.request("/internal/proxy/llm/custom/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "{}",
    });
    assert.equal(rebindRes.status, 403);
    assert.equal(fetched, false);

    // Ollama localhost blocked when allowLocalOllama=false, allowed when allowLocalOllama=true.
    const ollamaBlocked = createTestRouter({
      allowLocalOllama: false,
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      resolveLlmProvider: async () => ({
        baseUrl: "http://localhost:11434/v1",
        apiKey: undefined,
        authScheme: "none",
      }),
      fetch: async () => {
        fetched = true;
        return new Response("ok", { status: 200 });
      },
    }).router;
    assert.equal(
      (
        await ollamaBlocked.request("/internal/proxy/llm/ollama/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal(fetched, false);

    const ollamaAllowed = createTestRouter({
      allowLocalOllama: true,
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      resolveLlmProvider: async () => ({
        baseUrl: "http://localhost:11434/v1",
        apiKey: undefined,
        authScheme: "none",
      }),
    }).router;
    assert.equal(
      (
        await ollamaAllowed.request("/internal/proxy/llm/ollama/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: "{}",
        })
      ).status,
      200,
    );
  });

  it("validates WorkerChatBatchSchema and redacts secrets on POST /internal/runs/:runId/chat", async () => {
    const { router, state } = createTestRouter();
    const logsToken = signRunToken(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: "task/1-widget",
        scopes: ["logs"],
      },
      SECRET,
      300,
    );
    const completeOnlyToken = signRunToken(
      {
        runId: "run-1",
        orgId: ORG_ID,
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: "task/1-widget",
        scopes: ["complete"],
      },
      SECRET,
      300,
    );

    const wrongScopeRes = await router.request("/internal/runs/run-1/chat", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${completeOnlyToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(wrongScopeRes.status, 403);

    const res = await router.request("/internal/runs/run-1/chat", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${logsToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        runId: "run-1",
        events: [
          {
            seq: 1,
            itemKey: "tool-secret",
            kind: "tool",
            role: "assistant",
            text: "Running with super-secret-db-password",
            toolName: "bash",
            toolStatus: "completed",
            toolInput: { env: { DB_PASS: "super-secret-db-password" } },
            toolOutput: "connected using super-secret-db-password",
            durationMs: 42,
            at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(state.chats.length, 1);
    const stored = state.chats[0]!.batch.events[0]!;
    assert.equal(stored.text, "Running with <REDACTED>");
    assert.deepEqual(stored.toolInput, { env: { DB_PASS: "<REDACTED>" } });
    assert.equal(stored.toolOutput, "connected using <REDACTED>");
  });
});

function devRunToken(): string {
  return mintRunTokenForStage(
    {
      runId: "run-1",
      orgId: ORG_ID,
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "dev",
      stageKind: "DEVELOPMENT",
      allowedBranch: "task/1-widget",
    },
    SECRET,
  );
}

function chunkedBytes(totalBytes: number, chunkBytes = 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(120));
    },
  });
}

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

describe("request body caps on worker callbacks", () => {
  it("rejects oversized log and chat batches with 413 (declared and chunked) before parsing", async () => {
    const { router, state } = createTestRouter({ maxWorkerBatchBytes: 512 });
    const token = devRunToken();
    const bigBatch = JSON.stringify({
      runId: "run-1",
      entries: [{ seq: 0, stream: "stdout", line: "x".repeat(2000), at: new Date().toISOString() }],
    });

    const declared = await router.request("/internal/runs/run-1/logs", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": String(bigBatch.length) },
      body: bigBatch,
    });
    assert.equal(declared.status, 413);

    const chunked = await router.request(
      new Request("http://localhost/internal/runs/run-1/logs", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: chunkedBytes(4096, 128),
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(chunked.status, 413);

    const chat = await router.request("/internal/runs/run-1/chat", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "run-1", events: [], pad: "y".repeat(2000) }),
    });
    assert.equal(chat.status, 413);
    assert.equal(state.logs.length, 0);
    assert.equal(state.chats.length, 0);

    const ok = await router.request("/internal/runs/run-1/logs", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: "run-1",
        entries: [{ seq: 0, stream: "stdout", line: "small", at: new Date().toISOString() }],
      }),
    });
    assert.equal(ok.status, 200);
    assert.equal(state.logs.length, 1);
  });

  it("caps raw, JSON and multipart artifact uploads at maxArtifactBytes and stores nothing when exceeded", async () => {
    const { router, state } = createTestRouter({ maxArtifactBytes: 2048 });
    const token = devRunToken();
    const rawHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Artifact-Type": "LOG",
      "X-Artifact-Name": "big.bin",
    };

    const rawDeclared = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: { ...rawHeaders, "Content-Length": "4096" },
      body: new Uint8Array(4096),
    });
    assert.equal(rawDeclared.status, 413);

    const rawChunked = await router.request(
      new Request("http://localhost/internal/runs/run-1/artifacts", {
        method: "POST",
        headers: rawHeaders,
        body: chunkedBytes(8192, 512),
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(rawChunked.status, 413);

    const jsonTooBig = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "LOG", name: "big.txt", content: "z".repeat(4096) }),
    });
    assert.equal(jsonTooBig.status, 413);

    const form = new FormData();
    form.append("type", "LOG");
    form.append("name", "big-form.bin");
    form.append("file", new Blob([new Uint8Array(4096)]), "big-form.bin");
    // Serialize the form first so the request carries plain bytes, like a real socket would.
    const encodedForm = new Request("http://localhost/", { method: "POST", body: form });
    const multipartTooBig = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": encodedForm.headers.get("content-type") ?? "",
      },
      body: new Uint8Array(await encodedForm.arrayBuffer()),
    });
    assert.equal(multipartTooBig.status, 413);
    assert.equal(state.artifactsRecorded.length, 0);

    const fits = await router.request("/internal/runs/run-1/artifacts", {
      method: "POST",
      headers: rawHeaders,
      body: new Uint8Array(1024),
    });
    assert.equal(fits.status, 201);
    assert.equal(state.artifactsRecorded.length, 1);
    assert.equal(state.artifactsRecorded[0]!.sizeBytes, 1024);
  });
});

describe("run tokens are bound to run liveness", () => {
  function setup(initial: RunLiveness) {
    let liveness: RunLiveness = initial;
    const harness = createTestRouter({
      getRunLiveness: async (runId) => (runId === "run-1" ? liveness : { state: "unknown" }),
      runCompletionGraceMs: 60_000,
      resolveMcpServer: async () => ({
        id: "docs",
        url: "https://mcp.example.com/mcp",
        headers: {},
        secretsToRedact: [],
        stages: ["DEVELOPMENT"],
        timeoutMs: 10_000,
        enabled: true,
      }),
    });
    return {
      ...harness,
      set: (next: RunLiveness) => {
        liveness = next;
      },
    };
  }

  const refAdvert = "/internal/proxy/git/proj-1/acme/widget.git/info/refs?service=git-upload-pack";
  const pushBody = () =>
    buildReceivePackBody([`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/task/1-widget`]);

  it("serves spec, git, LLM, MCP and artifacts while the run is active", async () => {
    const { router, state } = setup({ state: "active" });
    const token = devRunToken();
    const bearer = { Authorization: `Bearer ${token}` };
    const basic = { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` };

    assert.equal((await router.request("/internal/runs/run-1/spec", { headers: bearer })).status, 200);
    assert.equal((await router.request(refAdvert, { headers: basic })).status, 200);
    const push = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
      method: "POST",
      headers: { ...basic, "Content-Type": "application/x-git-receive-pack-request" },
      body: pushBody(),
    });
    assert.equal(push.status, 200);
    const llm = await router.request("/internal/proxy/llm/openai/chat/completions", {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(llm.status, 200);
    const mcp = await router.request("/internal/proxy/mcp/docs", {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(mcp.status, 200);
    assert.equal(state.upstreamCalls.length, 4);
  });

  it("rejects spec (resolvedSecrets), git read/push, LLM and MCP for a finished run even though the token has not expired", async () => {
    for (const ended of [
      { state: "ended", endedAt: new Date(Date.now() - 5_000) },
      { state: "ended", endedAt: null },
      { state: "unknown" },
    ] satisfies RunLiveness[]) {
      const { router, state } = setup(ended);
      const token = devRunToken();
      const bearer = { Authorization: `Bearer ${token}` };
      const basic = { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` };

      const specRes = await router.request("/internal/runs/run-1/spec", { headers: bearer });
      assert.equal(specRes.status, 403);
      assert.deepEqual(await specRes.json(), { error: "Run is not active", code: "RUN_NOT_ACTIVE" });

      assert.equal((await router.request(refAdvert, { headers: basic })).status, 403);
      const push = await router.request("/internal/proxy/git/proj-1/acme/widget.git/git-receive-pack", {
        method: "POST",
        headers: { ...basic, "Content-Type": "application/x-git-receive-pack-request" },
        body: pushBody(),
      });
      assert.equal(push.status, 403);

      const llm = await router.request("/internal/proxy/llm/openai/chat/completions", {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(llm.status, 403);

      const mcp = await router.request("/internal/proxy/mcp/docs", {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(mcp.status, 403);
      assert.equal(state.upstreamCalls.length, 0, "nothing may reach an upstream for a dead run");
    }
  });

  it("accepts final artifact uploads only within the completion grace window; logs and /complete stay accepted", async () => {
    const { router, state, set } = setup({ state: "ended", endedAt: new Date(Date.now() - 10_000) });
    const token = devRunToken();
    const upload = () =>
      router.request("/internal/runs/run-1/artifacts", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "text/plain",
          "X-Artifact-Type": "LOG",
          "X-Artifact-Name": "final.log",
        },
        body: "final output",
      });

    assert.equal((await upload()).status, 201, "10s after completion is inside the 60s grace");
    assert.equal(state.artifactsRecorded.length, 1);

    set({ state: "ended", endedAt: new Date(Date.now() - 120_000) });
    assert.equal((await upload()).status, 403, "grace expired");
    set({ state: "ended", endedAt: null });
    assert.equal((await upload()).status, 403, "unknown end time gets no grace");
    assert.equal(state.artifactsRecorded.length, 1);

    // Normal completion ordering is untouched: trailing logs and the completion post still land.
    const logs = await router.request("/internal/runs/run-1/logs", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: "run-1",
        entries: [{ seq: 0, stream: "stdout", line: "bye", at: new Date().toISOString() }],
      }),
    });
    assert.equal(logs.status, 200);
    const complete = await router.request("/internal/runs/run-1/complete", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "run-1", status: "COMPLETED", exitCode: 0, durationMs: 5 }),
    });
    assert.equal(complete.status, 200);
    assert.equal(state.completions.length, 1);
  });
});

describe("LLM proxy usage accounting", () => {
  const usageBody = JSON.stringify({ id: "r", usage: { prompt_tokens: 120, completion_tokens: 30 } });

  function setup(activeRunIds: string[], responseBody = usageBody) {
    const billed: Array<{ runId: string; inputTokens: number; outputTokens: number }> = [];
    const unattributed: UnattributedProxyUsage[] = [];
    const upstreamBodies: string[] = [];
    const config = buildSampleConfig();
    const { router } = createTestRouter({
      onProxyUsage: async (runId, delta) => {
        billed.push({ runId, inputTokens: delta.inputTokens, outputTokens: delta.outputTokens });
      },
      onUnattributedProxyUsage: (event) => {
        unattributed.push(event);
      },
      sandbox: {
        getBootstrapSpec: async () => null,
        isSandboxActive: async (id) => id === "sbx-1",
        resolveSandboxMcpContext: async () => ({
          projectId: "proj-1",
          config,
          activeRunSpecs: activeRunIds.map((id) => buildSampleSpec(id)),
        }),
        onSandboxReady: async () => true,
        onSandboxHeartbeat: async () => true,
        attachStream: () => () => undefined,
        refreshSandboxToken: async () => null,
        refreshRunToken: async () => null,
      },
      fetch: async (_input, init) => {
        upstreamBodies.push(init?.body ? Buffer.from(await new Response(init.body).arrayBuffer()).toString("utf8") : "");
        return new Response(responseBody, { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const sandboxToken = signSandboxToken(
      { orgId: ORG_ID, sandboxId: "sbx-1", taskId: "task-1", projectId: "proj-1" },
      SECRET,
    );
    const call = async (token: string, provider = "openai", body = "{}") => {
      const res = await router.request(`/internal/proxy/llm/${provider}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
      });
      assert.equal(res.status, 200);
      await res.text();
      await flushAsync();
    };
    return { call, sandboxToken, billed, unattributed, upstreamBodies };
  }

  it("bills sandbox-token traffic to the sandbox's single active run", async () => {
    const { call, sandboxToken, billed, unattributed } = setup(["run-solo"]);
    await call(sandboxToken);
    assert.deepEqual(billed, [{ runId: "run-solo", inputTokens: 120, outputTokens: 30 }]);
    assert.equal(unattributed.length, 0);
  });

  it("records sandbox-token usage against the sandbox/task when zero or several runs are active", async () => {
    for (const runIds of [[], ["run-a", "run-b"]]) {
      const { call, sandboxToken, billed, unattributed } = setup(runIds);
      await call(sandboxToken);
      assert.equal(billed.length, 0, "must not be misattributed to an arbitrary run");
      assert.equal(unattributed.length, 1);
      const event = unattributed[0]!;
      assert.equal(event.reason, "sandbox_no_single_run");
      assert.equal(event.sandboxId, "sbx-1");
      assert.equal(event.taskId, "task-1");
      assert.equal(event.orgId, ORG_ID);
      assert.equal(event.runId, null);
      assert.deepEqual(event.candidateRunIds, runIds);
      assert.equal(event.usage.inputTokens, 120);
      assert.equal(event.usage.outputTokens, 30);
    }
  });

  it("records an explicit gap when a run-token response carries no usage block", async () => {
    const { call, billed, unattributed } = setup([], JSON.stringify({ id: "no-usage" }));
    await call(devRunToken());
    assert.equal(billed.length, 0);
    assert.equal(unattributed.length, 1);
    assert.equal(unattributed[0]!.reason, "no_usage_reported");
    assert.equal(unattributed[0]!.runId, "run-1");
  });

  it("asks known OpenAI-compatible upstreams for stream usage, and leaves custom upstreams and explicit client choices alone", async () => {
    const { call, upstreamBodies } = setup([]);
    const token = devRunToken();

    await call(token, "openai", '{"model":"gpt-x","stream":true,"messages":[]}');
    assert.deepEqual(JSON.parse(upstreamBodies[0]!), {
      stream_options: { include_usage: true },
      model: "gpt-x",
      stream: true,
      messages: [],
    });

    // Non-streamed request: untouched.
    await call(token, "openai", '{"model":"gpt-x","messages":[]}');
    assert.equal(upstreamBodies[1], '{"model":"gpt-x","messages":[]}');

    // Client already decided: untouched.
    const explicit = '{"model":"gpt-x","stream":true,"stream_options":{"include_usage":false}}';
    await call(token, "openai", explicit);
    assert.equal(upstreamBodies[2], explicit);

    // Custom (tenant-configured) upstream may not understand stream_options: untouched.
    const custom = '{"model":"agnes-1","stream":true,"messages":[]}';
    await call(token, "agnes", custom);
    assert.equal(upstreamBodies[3], custom);
  });
});

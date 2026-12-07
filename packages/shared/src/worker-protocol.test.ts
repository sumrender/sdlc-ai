import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProjectConfigV3Schema } from "./config.js";
import {
  RunSpecSchema,
  SandboxCommandSchema,
  SandboxReadyPayloadSchema,
  WorkerChatBatchSchema,
  WorkerCompletePayloadSchema,
  WorkerControlResponseSchema,
  WorkerLogBatchSchema,
  WorkerStateReportSchema,
  stageNeedsRuntimeEnv,
} from "./worker-protocol.js";
import { PreviewLogLineSchema, SseMessageSchema } from "./domain.js";
import { PauseTaskSchema, ResumeTaskSchema, SteerTaskSchema } from "./api.js";

describe("worker-protocol schemas", () => {
  const config = ProjectConfigV3Schema.parse({
    version: 3,
    components: [
      { id: "api", name: "API", dir: "apps/api", paths: ["apps/api/**"] },
      {
        id: "web",
        name: "Web",
        dir: "apps/web",
        paths: ["apps/web/**"],
        dependsOn: ["api"],
        verify: {
          runner: "playwright",
          processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:4173" }],
          tests: [{ name: "e2e", command: "pnpm test:e2e" }],
        },
      },
    ],
    reviewers: [{ id: "security", name: "Security", preset: "security", checklist: ["Check auth"], appliesTo: "all" }],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING" },
      { id: "development", name: "Development", kind: "DEVELOPMENT" },
      { id: "verify-web", name: "E2E", kind: "VERIFY_COMPONENT", componentId: "web" },
      { id: "review", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["security"] },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
    ],
  });

  it("parses RunSpecSchema for an LLM run and a deterministic VERIFY run", () => {
    const devSpec = RunSpecSchema.parse({
      runId: "run-1",
      runKind: "DEVELOPER",
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "development",
      stageKind: "DEVELOPMENT",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
      task: { title: "Add feature", description: "Details", plan: "Step 1" },
      config,
      gitProxyUrl: "http://host.docker.internal:4000/worker/runs/run-1/git",
      llmProxyUrl: "http://host.docker.internal:4000/worker/runs/run-1/llm",
      artifactUploadUrl: "http://host.docker.internal:4000/worker/runs/run-1/artifacts",
      logUrl: "http://host.docker.internal:4000/worker/runs/run-1/logs",
      completeUrl: "http://host.docker.internal:4000/worker/runs/run-1/complete",
      agentPrompt: "Implement feature",
      resolvedSecrets: { APP_SECRET: "val" },
      componentIds: ["api", "web"],
    });
    assert.equal(devSpec.runKind, "DEVELOPER");
    assert.deepEqual(devSpec.commandGateCommands, []);
    assert.equal(devSpec.verifyComponentId, null);

    const verifySpec = RunSpecSchema.parse({
      runId: "run-2",
      runKind: "VERIFY",
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "verify-web",
      stageKind: "VERIFY_COMPONENT",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
      task: { title: "Add feature", description: "Details" },
      config,
      gitProxyUrl: "http://host.docker.internal:4000/worker/runs/run-2/git",
      llmProxyUrl: "http://host.docker.internal:4000/worker/runs/run-2/llm",
      artifactUploadUrl: "http://host.docker.internal:4000/worker/runs/run-2/artifacts",
      logUrl: "http://host.docker.internal:4000/worker/runs/run-2/logs",
      completeUrl: "http://host.docker.internal:4000/worker/runs/run-2/complete",
      verifyComponentId: "web",
    });
    assert.equal(verifySpec.agentPrompt, null);
    assert.equal(verifySpec.verifyComponentId, "web");
    assert.equal(stageNeedsRuntimeEnv("PLANNING"), false);
    assert.equal(stageNeedsRuntimeEnv("AGENT_REVIEW"), false);
    assert.equal(stageNeedsRuntimeEnv("DEVELOPMENT"), true);
    assert.equal(stageNeedsRuntimeEnv("VERIFY_COMPONENT"), true);
    assert.equal(stageNeedsRuntimeEnv("COMMAND_GATE"), true);

    const verifyWithHeadSha = RunSpecSchema.parse({
      ...verifySpec,
      repo: { ...verifySpec.repo, headSha: "a".repeat(40) },
    });
    assert.equal(verifyWithHeadSha.repo.headSha, "a".repeat(40));
    assert.equal(
      RunSpecSchema.safeParse({
        ...verifySpec,
        repo: { ...verifySpec.repo, headSha: "not-a-sha" },
      }).success,
      false,
    );

    // PLANNING may omit branchName, while AGENT_REVIEW requires reviewerId + prompt + branch
    const planSpec = RunSpecSchema.parse({
      runId: "run-3",
      runKind: "PLANNER",
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "planning",
      stageKind: "PLANNING",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: null },
      task: { title: "Add feature", description: "Details" },
      config,
      gitProxyUrl: "http://host.docker.internal:4000/worker/runs/run-3/git",
      llmProxyUrl: "http://host.docker.internal:4000/worker/runs/run-3/llm",
      artifactUploadUrl: "http://host.docker.internal:4000/worker/runs/run-3/artifacts",
      logUrl: "http://host.docker.internal:4000/worker/runs/run-3/logs",
      completeUrl: "http://host.docker.internal:4000/worker/runs/run-3/complete",
      agentPrompt: "Plan this feature",
    });
    assert.equal(planSpec.repo.branchName, null);

    // Reject contradictory stageKind/runKind, missing reviewerId, non-http URL, and HUMAN_REVIEW
    assert.equal(
      RunSpecSchema.safeParse({ ...devSpec, runKind: "PLANNER" }).success,
      false,
    );
    assert.equal(
      RunSpecSchema.safeParse({
        ...devSpec,
        stageKind: "AGENT_REVIEW",
        runKind: "REVIEWER",
        reviewerId: null,
      }).success,
      false,
    );
    assert.equal(
      RunSpecSchema.safeParse({ ...devSpec, gitProxyUrl: "ftp://bad-host/git" }).success,
      false,
    );
    assert.equal(
      RunSpecSchema.safeParse({ ...devSpec, stageKind: "HUMAN_REVIEW" }).success,
      false,
    );
  });

  it("validates WorkerLogBatchSchema and rejects empty batches", () => {
    const batch = WorkerLogBatchSchema.parse({
      runId: "run-1",
      entries: [
        { seq: 0, stream: "stdout", line: "hello", at: "2026-01-01T00:00:00Z" },
        { seq: 1, stream: "stderr", source: "api", line: "warn", at: "2026-01-01T00:00:01Z" },
      ],
    });
    assert.equal(batch.entries.length, 2);
    assert.equal(batch.entries[0]?.source, undefined);
    assert.equal(batch.entries[1]?.source, "api");

    const previewLine = PreviewLogLineSchema.parse({
      service: "web",
      stream: "stdout",
      line: "listening on 3000",
      at: "2026-01-01T00:00:00Z",
    });
    assert.equal(previewLine.service, "web");
    assert.equal(previewLine.stream, "stdout");

    assert.equal(
      WorkerLogBatchSchema.safeParse({ runId: "run-1", entries: [] }).success,
      false,
    );
  });

  it("validates WorkerCompletePayloadSchema for planner, commandResults, review, testSummary, and artifacts", () => {
    const plannerPayload = WorkerCompletePayloadSchema.parse({
      runId: "run-plan",
      status: "COMPLETED",
      planner: { plan: null, question: { text: "REST or GraphQL?", options: ["REST", "GraphQL"] } },
    });
    assert.equal(plannerPayload.planner?.question?.text, "REST or GraphQL?");

    const payload = WorkerCompletePayloadSchema.parse({
      runId: "run-1",
      status: "COMPLETED",
      exitCode: 0,
      durationMs: 1234,
      commandResults: [
        {
          name: "typecheck",
          command: "pnpm typecheck",
          componentId: "api",
          exitCode: 0,
          durationMs: 420,
          passed: true,
        },
      ],
      review: {
        verdict: "REJECT",
        findings: [{ severity: "HIGH", message: "Missing validation", file: "apps/api/src/index.ts", line: 42 }],
      },
      testSummary: {
        passed: 10,
        failed: 0,
        skipped: 1,
        summaryMarkdown: "10 passed",
      },
      changedFiles: ["apps/api/src/index.ts"],
      artifacts: [
        {
          type: "REPORT",
          name: "playwright-report.html",
          storageKey: "tasks/t1/runs/r1/playwright-report.html",
          contentType: "text/html",
          sizeBytes: 2048,
        },
      ],
    });
    assert.equal(payload.commandResults[0]?.passed, true);
    assert.equal(payload.review?.verdict, "REJECT");
    assert.equal(payload.artifacts[0]?.type, "REPORT");
    assert.equal(payload.usage, null);
  });

  it("validates control/state schemas, usage SSE messages, and pause/resume/steer API schemas", () => {
    const ctrl = WorkerControlResponseSchema.parse({
      controlState: "PAUSE_REQUESTED",
      commands: [
        {
          id: "cmd-1",
          agentRunId: "run-1",
          taskId: "task-1",
          seq: 1,
          kind: "PAUSE_AND_STEER",
          message: "Focus on unit tests first",
          status: "PENDING",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      maxIdlePauseMs: 1_800_000,
    });
    assert.equal(ctrl.commands[0]?.kind, "PAUSE_AND_STEER");

    const state = WorkerStateReportSchema.parse({
      runId: "run-1",
      state: "PAUSED",
      opencodeSessionId: "ses_123",
      ackedCommandIds: ["cmd-1"],
      usage: {
        inputTokens: 1200,
        outputTokens: 350,
        reasoningTokens: 40,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        costUsd: 0.0042,
      },
    });
    assert.equal(state.usage?.inputTokens, 1200);

    const sse = SseMessageSchema.parse({
      kind: "agent_usage",
      orgId: "org-1",
      projectId: "proj-1",
      taskId: "task-1",
      agentRunId: "run-1",
      usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.001, pricingTier: "paid" },
      at: "2026-01-01T00:00:00Z",
    });
    assert.equal(sse.kind, "agent_usage");

    assert.equal(PauseTaskSchema.safeParse({ agentRunId: "run-1" }).success, true);
    assert.equal(ResumeTaskSchema.safeParse({}).success, true);
    assert.equal(SteerTaskSchema.safeParse({ message: "  Use zod  " }).success, true);
    assert.equal(SteerTaskSchema.safeParse({ message: "   " }).success, false);
  });

  it("validates RunSpecSchema for PREVIEW runs", () => {
    const configWithPreview = ProjectConfigV3Schema.parse({
      ...config,
      preview: {
        componentId: "web",
        processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:4173" }],
        expose: { port: 4173 },
      },
    });

    const validPreview = RunSpecSchema.parse({
      runId: "preview-1",
      runKind: "PREVIEW",
      taskId: "task-1",
      projectId: "proj-1",
      stageId: "preview",
      stageKind: "HUMAN_REVIEW",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
      task: { title: "Add feature", description: "Details" },
      config: configWithPreview,
      gitProxyUrl: "http://host.docker.internal:4000/internal/runs/preview-1/git",
      llmProxyUrl: "http://host.docker.internal:4000/internal/runs/preview-1/llm",
      artifactUploadUrl: "http://host.docker.internal:4000/internal/runs/preview-1/artifacts",
      logUrl: "http://host.docker.internal:4000/internal/runs/preview-1/logs",
      completeUrl: "http://host.docker.internal:4000/internal/runs/preview-1/complete",
      previewReadyUrl: "http://host.docker.internal:4000/internal/runs/preview-1/preview-ready",
    });
    assert.equal(validPreview.runKind, "PREVIEW");

    // Missing previewReadyUrl
    assert.equal(
      RunSpecSchema.safeParse({ ...validPreview, previewReadyUrl: undefined }).success,
      false,
    );

    // Missing config.preview
    assert.equal(
      RunSpecSchema.safeParse({ ...validPreview, config }).success,
      false,
    );
  });

  it("validates RunSpecSchema for STANDALONE_E2E runs", () => {
    const validE2e = RunSpecSchema.parse({
      runId: "e2e-1",
      runKind: "STANDALONE_E2E",
      taskId: "e2e-1",
      projectId: "proj-1",
      stageId: "standalone-e2e",
      stageKind: "VERIFY_COMPONENT",
      stageVisit: 1,
      attempt: 1,
      repo: { owner: "org", repo: "app", defaultBranch: "main", ref: "feature/login" },
      task: { title: "Standalone E2E (feature/login)", description: "" },
      config,
      gitProxyUrl: "http://host.docker.internal:4000/internal/runs/e2e-1/git",
      llmProxyUrl: "http://host.docker.internal:4000/internal/runs/e2e-1/llm",
      artifactUploadUrl: "http://host.docker.internal:4000/internal/runs/e2e-1/artifacts",
      logUrl: "http://host.docker.internal:4000/internal/runs/e2e-1/logs",
      completeUrl: "http://host.docker.internal:4000/internal/runs/e2e-1/complete",
      e2eOptions: {
        componentIds: ["web"],
        capture: { video: "on", trace: "retain-on-failure", htmlReport: true },
        grep: "@smoke",
        specPaths: ["apps/web/e2e/login.spec.ts"],
      },
    });
    assert.equal(validE2e.runKind, "STANDALONE_E2E");
    assert.equal(validE2e.e2eOptions?.capture.video, "on");

    // Rejects component without verify config
    assert.equal(
      RunSpecSchema.safeParse({
        ...validE2e,
        e2eOptions: {
          componentIds: ["api"],
          capture: { video: "off", trace: "off", htmlReport: false },
        },
      }).success,
      false,
    );

    // Rejects missing e2eOptions
    assert.equal(
      RunSpecSchema.safeParse({
        ...validE2e,
        e2eOptions: undefined,
      }).success,
      false,
    );
  });

  it("validates chat batch, sandbox skills, and RUN_CONTROL delivery/skill fields", () => {
    const batch = WorkerChatBatchSchema.parse({
      runId: "run-1",
      events: [
        {
          seq: 0,
          itemKey: "tool:t1",
          kind: "tool",
          role: "assistant",
          text: "Read src/index.ts",
          toolName: "read",
          toolStatus: "completed",
          toolInput: { filePath: "src/index.ts" },
          toolOutput: "export const ok = true;",
          durationMs: 42,
          at: "2026-12-07T00:00:00.000Z",
        },
      ],
    });
    assert.equal(batch.events[0]?.toolStatus, "completed");

    const ready = SandboxReadyPayloadSchema.parse({
      sandboxId: "sb-1",
      setupComponentIds: ["api"],
      availableSkills: [{ id: "tdd", name: "tdd", description: "Test first" }],
    });
    assert.equal(ready.availableSkills[0]?.kind, "skill");

    const cmd = SandboxCommandSchema.parse({
      type: "RUN_CONTROL",
      runId: "run-1",
      commandId: "cmd-1",
      kind: "STEER",
      message: "Run tests",
      delivery: "queue",
      skillName: "tdd",
      skillKind: "skill",
    });
    assert.equal(cmd.type, "RUN_CONTROL");
    if (cmd.type === "RUN_CONTROL") {
      assert.equal(cmd.delivery, "queue");
      assert.equal(cmd.skillName, "tdd");
    }
  });
});

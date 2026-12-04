import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lte, ne, notInArray, sql } from "drizzle-orm";
import {
  DEFAULT_MAX_CONCURRENT_TASKS,
  DUPLICATE_TASK_ERROR_CODE,
  MAX_CONCURRENT_TASKS_ERROR_CODE,
  ProjectConfigV3Schema,
  RunKindSchema,
  RunSpecSchema,
  affectedComponents,
  applicableReviewers,
  extractSecretRefs,
  parseGitHubRef,
  pauseAvailability,
  redactSecrets,
  resumeAvailability,
  retryAvailability,
  retryWithNewBranchAvailability,
  sendBackAvailability,
  stageNeedsRuntimeEnv,
  steerAvailability,
  stopAvailability,
  type BoardTask,
  type CreateTaskInput,
  type DecideReviewInput,
  type DeleteTaskInput,
  type DeleteTaskResult,
  type Finding,
  type HumanReviewInput,
  type McpStageKind,
  type PauseTaskInput,
  type ProjectConfigV3,
  type ResumeTaskInput,
  type ReviewerConfig,
  type RunControlState,
  type RunKind,
  type RunSpec,
  type SendReviewBackInput,
  type StageConfig,
  type SteerTaskInput,
  type TaskDetail,
  type TokenUsage,
  type UpdateReviewInput,
  type Verdict,
  type WorkerCommandResult,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
  type WorkerStateReport,
} from "@sdlc-ai/shared";
import {
  agentRunCommands,
  agentRuns,
  approvals,
  artifacts,
  deployments,
  events,
  projects,
  questions,
  reviews,
  taskPreviews,
  tasks,
  testRuns,
  type AgentRunCommandRow,
  type AgentRunRow,
  type ReviewRow,
  type TaskRow,
  type TestRunRow,
} from "../db/schema.js";
import { env } from "../env.js";
import { HttpError, errorMessage } from "../errors.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import {
  FORBIDDEN_WORKER_SECRET_NAMES,
  TaskSandboxManager,
  extractProviderSecretNames,
} from "../execution/sandbox-manager.js";
import { renderBranchName } from "../integrations/github.js";
import { classifyPricingTier, computeCostUsd, getCachedModelPricing } from "../integrations/opencode-models.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { RecordArtifactInput } from "../routes/internal.js";
import type { ProxyUsageDelta } from "../routes/llm-usage-tap.js";
import { PreviewService } from "../preview/service.js";
import { TIMEOUTS, type Deps } from "./deps.js";
import { isTerminalDeployment, pollDeploymentsForStage } from "./deployments.js";
import {
  describeGitHubChecksCommand,
  evaluateGitHubChecks,
  extractHeadShaFromRef,
  GITHUB_CHECKS_REF_PREFIX,
  isControlPlaneTestRunRef,
} from "./github-checks.js";
import {
  formatPipelineVerificationSummary,
  renderPrDescription,
  renderVerificationComment,
  type RecordedCheckSummary,
} from "./pr-report.js";
import {
  acquireTaskLock,
  buildTaskDetailDto,
  emitStageTransitionEvents,
  failTask,
  getTask,
  isActiveRun,
  isUuid,
  nextAgentAttempt,
  nextStageVisit,
  nextTestAttempt,
  parseSnapshotConfig,
  reconcileAgentRunUsage,
  requireProject,
  requireTask,
  reviewsForLatestReviewCycle,
  setStatus,
  tail,
  toAgentRunCommandDto,
  toQuestionDto,
  toTaskSummary,
  transitionStageInTx,
  updateTask,
} from "./tasks.js";

const GLOBAL_START_LOCK_KEY = 424_242;
const MAX_BUFFERED_LOG_BYTES = 2 * 1024 * 1024;

/** Active tasks holding execution slots: executing stages (excl. TODO/DONE/DEPLOY) in RUNNING or PAUSED status. */
function activeTasksCondition() {
  return and(
    notInArray(tasks.stageKind, ["TODO", "DONE", "DEPLOY"]),
    inArray(tasks.status, ["RUNNING", "PAUSED"]),
  );
}

export { FORBIDDEN_WORKER_SECRET_NAMES, extractProviderSecretNames };

function stageToMcpStage(stageKind: StageConfig["kind"], runKind?: RunKind): McpStageKind | null {
  switch (stageKind) {
    case "PLANNING":
      return "PLANNING";
    case "DEVELOPMENT":
      return "DEVELOPMENT";
    case "AGENT_REVIEW":
      return "AGENT_REVIEW";
    case "VERIFY_COMPONENT":
      return runKind === "TEST_WRITER" ? "TEST_WRITER" : null;
    case "COMMAND_GATE":
    case "GITHUB_CHECKS":
    case "HUMAN_REVIEW":
    case "DEPLOY":
      return null;
  }
}

/**
 * Filters decrypted project secrets so workers ONLY receive non-GitHub,
 * non-LLM, non-deploy, non-remote-MCP secrets explicitly referenced by
 * runtime/component/commandGate or active-stage local stdio MCP config.
 */
export function buildWorkerResolvedSecrets(
  config: ProjectConfigV3,
  stage: StageConfig,
  decryptedSecrets: Record<string, string>,
  runKind?: RunKind,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  if (stageNeedsRuntimeEnv(stage.kind)) {
    for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);
  }
  for (const comp of config.components) {
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.checks)) refs.add(name);
    for (const name of extractSecretRefs(comp.unitTests)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
    if (comp.verify) {
      for (const name of extractSecretRefs(comp.verify)) refs.add(name);
    }
  }
  if (stage.kind === "COMMAND_GATE") {
    for (const name of extractSecretRefs(stage.commands)) refs.add(name);
  }
  const activeMcpStage = stageToMcpStage(stage.kind, runKind);
  if (activeMcpStage) {
    for (const srv of config.agent.mcpServers) {
      if (srv.type === "local" && srv.enabled && srv.stages.includes(activeMcpStage)) {
        for (const name of extractSecretRefs(srv.env)) {
          refs.add(name);
        }
      }
    }
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

/**
 * Filters decrypted project secrets for ephemeral PREVIEW workers: allows
 * runtime/sidecar/component/preview secrets while blocking GitHub, LLM, deploy,
 * and remote-MCP credentials.
 */
export function buildPreviewResolvedSecrets(
  config: ProjectConfigV3,
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);
  for (const comp of config.components) {
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
  }
  if (config.preview) {
    for (const name of extractSecretRefs(config.preview)) refs.add(name);
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

export function nextRetryBranchName(
  currentBranch: string | null,
  taskId: string,
  title: string,
  template: string,
  issueNumber?: number | null,
): string {
  if (!currentBranch) {
    return renderBranchName(template, taskId, title, issueNumber);
  }
  const match = currentBranch.match(/^(.*)-r(\d+)$/);
  if (match?.[1] && match[2]) {
    const nextNum = Number.parseInt(match[2], 10) + 1;
    return `${match[1]}-r${nextNum}`;
  }
  return `${currentBranch}-r2`;
}

export interface WorkflowServiceOptions {
  reconcileGraceMs?: number;
  maxGlobalConcurrentTasks?: number;
  controlPlanePublicUrl?: string;
  sandboxManagerEnabled?: boolean;
  sandboxManagerMode?: "persistent" | "oneshot";
  sandboxIdleTimeoutSec?: number;
}

export class WorkflowService {
  readonly deps: Deps;
  readonly sandboxManager: TaskSandboxManager;
  readonly preview: PreviewService;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly activeRunSpecs = new Map<string, RunSpec>();
  private readonly logBuffers = new Map<string, { chunks: string[]; bytes: number }>();
  private readonly missingOrExitedSince = new Map<string, number>();
  private adoptedTaskIds = new Set<string>();
  private readonly inFlightLaunches = new Set<string>();
  private readonly pendingStopTimers = new Map<string, { taskId: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly inFlightStops = new Map<string, { taskId: string; promise: Promise<void> }>();
  private readonly reconcileGraceMs: number;
  private readonly maxGlobalConcurrentTasks: number;
  private readonly controlPlanePublicUrl: string;

  constructor(deps: Deps, options: WorkflowServiceOptions = {}) {
    this.deps = deps;
    this.reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? TIMEOUTS.RECONCILE_GRACE_MS;
    this.maxGlobalConcurrentTasks = options.maxGlobalConcurrentTasks ?? env.MAX_GLOBAL_CONCURRENT_TASKS;
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? env.CONTROL_PLANE_URL).replace(/\/+$/, "");
    this.sandboxManager = new TaskSandboxManager(
      {
        db: deps.db,
        executionPlane: deps.executionPlane,
        bus: deps.bus,
        registry: deps.registry,
        runTokenSecret: deps.runTokenSecret,
        workerControlPlaneUrl: deps.workerControlPlaneUrl,
        getRunSpec: async (runId) =>
          (await this.getRunSpec(runId)) ?? (await this.preview.getRunSpecForPreview(runId)),
      },
      {
        enabled: options.sandboxManagerEnabled,
        mode: options.sandboxManagerMode,
        idleTimeoutSec: options.sandboxIdleTimeoutSec,
        reconcileGraceMs: this.reconcileGraceMs,
      },
    );
    this.preview = new PreviewService(deps, {
      controlPlanePublicUrl: this.controlPlanePublicUrl,
      reconcileGraceMs: this.reconcileGraceMs,
      sandboxManager: this.sandboxManager,
    });
  }

  private withTaskChain<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(taskId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(taskId, tail);
    return run.finally(() => {
      if (this.chains.get(taskId) === tail) {
        this.chains.delete(taskId);
      }
    });
  }

  dropTaskState(taskId: string): void {
    this.chains.delete(taskId);
    this.preview.dropLogsForTask(taskId);
    for (const [runId, spec] of this.activeRunSpecs.entries()) {
      if (spec.taskId === taskId) {
        this.activeRunSpecs.delete(runId);
        this.logBuffers.delete(runId);
        this.missingOrExitedSince.delete(runId);
      }
    }
  }

  // ---- Internal Router Callbacks ------------------------------------------

  async getRunSpec(runId: string): Promise<RunSpec | null> {
    const cached = this.activeRunSpecs.get(runId);
    if (cached) return cached;
    if (!isUuid(runId)) return null;

    const [agentRun] = await this.deps.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);

    if (agentRun) {
      const task = await this.deps.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, agentRun.taskId))
        .limit(1)
        .then((r) => r[0]);
      if (!task) return null;
      const runtime = await this.deps.registry.forProject(task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === agentRun.stageId);
      if (!stage) return null;
      const runKind = RunKindSchema.parse(agentRun.agent);
      const prompt = await this.buildPromptForStage(task, config, stage, runKind, agentRun.reviewerId);
      const spec = this.assembleRunSpec({
        runId: agentRun.id,
        runKind,
        task,
        runtime,
        config,
        stage,
        stageVisit: agentRun.stageVisit,
        attempt: agentRun.attempt,
        agentPrompt: prompt,
        reviewerId: agentRun.reviewerId,
        verifyComponentId: agentRun.componentId,
        model: agentRun.model,
      });
      if (isActiveRun(agentRun.status)) {
        this.activeRunSpecs.set(runId, spec);
      }
      return spec;
    }

    const [testRun] = await this.deps.db
      .select()
      .from(testRuns)
      .where(eq(testRuns.id, runId))
      .limit(1);
    if (!testRun) return null;

    const task = await this.deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, testRun.taskId))
      .limit(1)
      .then((r) => r[0]);
    if (!task) return null;
    const runtime = await this.deps.registry.forProject(task.projectId);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const stage = config.pipeline.find((s) => s.id === testRun.stageId);
    if (!stage) return null;

    const runKind: RunKind = stage.kind === "COMMAND_GATE" ? "COMMAND_GATE" : "VERIFY";
    const spec = this.assembleRunSpec({
      runId: testRun.id,
      runKind,
      task,
      runtime,
      config,
      stage,
      stageVisit: testRun.stageVisit,
      attempt: testRun.attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: testRun.componentId,
      model: null,
    });
    if (isActiveRun(testRun.status)) {
      this.activeRunSpecs.set(runId, spec);
    }
    return spec;
  }

  async getSecretsForRun(projectId: string, _runId: string): Promise<readonly string[]> {
    const runtime = await this.deps.registry.forProject(projectId);
    return Object.values(runtime.secrets);
  }

  async onWorkerLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    const spec = await this.getRunSpec(runId);
    if (!spec) return;
    const isTestRun = spec.runKind === "VERIFY" || spec.runKind === "COMMAND_GATE";
    const ref = isTestRun ? { testRunId: runId } : { agentRunId: runId };

    const runtime = await this.deps.registry.forProject(spec.projectId).catch(() => null);
    const secretValues = runtime ? Object.values(runtime.secrets) : [];
    const shouldBuffer = this.activeRunSpecs.has(runId);

    let buf = shouldBuffer ? this.logBuffers.get(runId) : undefined;
    if (shouldBuffer && !buf) {
      buf = { chunks: [], bytes: 0 };
      this.logBuffers.set(runId, buf);
    }

    for (const entry of batch.entries) {
      const safeLine = redactSecrets(entry.line, secretValues);
      this.deps.bus.output(spec.taskId, ref, safeLine, spec.projectId);
      if (buf) {
        const formatted = `${entry.at} [${entry.stream}] ${safeLine}\n`;
        if (buf.bytes + formatted.length <= MAX_BUFFERED_LOG_BYTES) {
          buf.chunks.push(formatted);
          buf.bytes += formatted.length;
        }
      }
    }
  }

  async recordArtifact(input: RecordArtifactInput): Promise<void> {
    const [agentRun] = await this.deps.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(eq(agentRuns.id, input.runId))
      .limit(1);
    const agentRunId = agentRun ? input.runId : null;
    const testRunId = agentRun ? null : input.runId;

    await this.deps.db.insert(artifacts).values({
      taskId: input.taskId,
      stageId: input.stageId,
      agentRunId,
      testRunId,
      type: input.type,
      name: input.name,
      storageKey: input.storageKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
    });
  }

  async onWorkerComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(runId)) return;

    // 1. Determine whether this runId belongs to agentRuns or testRuns and claim atomically.
    const claimed = await this.deps.db.transaction(async (tx) => {
      const now = new Date();
      const [existingAgent] = await tx
        .select()
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
        .for("update")
        .limit(1);

      if (existingAgent) {
        const inputTokens = Math.max(existingAgent.inputTokens, payload.usage?.inputTokens ?? 0);
        const outputTokens = Math.max(existingAgent.outputTokens, payload.usage?.outputTokens ?? 0);
        const reasoningTokens = Math.max(existingAgent.reasoningTokens, payload.usage?.reasoningTokens ?? 0);
        const cacheReadTokens = Math.max(existingAgent.cacheReadTokens, payload.usage?.cacheReadTokens ?? 0);
        const cacheWriteTokens = Math.max(existingAgent.cacheWriteTokens, payload.usage?.cacheWriteTokens ?? 0);

        const maxInput = Math.max(inputTokens, existingAgent.proxyInputTokens);
        const maxOutput = Math.max(outputTokens, existingAgent.proxyOutputTokens);
        const maxReasoning = Math.max(reasoningTokens, existingAgent.proxyReasoningTokens);
        const maxCacheRead = Math.max(cacheReadTokens, existingAgent.proxyCacheReadTokens);
        const maxCacheWrite = Math.max(cacheWriteTokens, existingAgent.proxyCacheWriteTokens);

        const pricingTier = classifyPricingTier(existingAgent.model);
        const pricing = getCachedModelPricing(existingAgent.model);
        const computedCost = computeCostUsd(
          {
            inputTokens: maxInput,
            outputTokens: maxOutput,
            reasoningTokens: maxReasoning,
            cacheReadTokens: maxCacheRead,
            cacheWriteTokens: maxCacheWrite,
          },
          pricing,
          pricingTier,
        );
        const costUsd =
          pricingTier === "free"
            ? 0
            : pricingTier === "go"
              ? null
              : (computedCost ?? payload.usage?.costUsd ?? existingAgent.costUsd ?? null);

        const extraPausedMs =
          existingAgent.status === "PAUSED" && existingAgent.pausedAt
            ? Math.max(0, now.getTime() - existingAgent.pausedAt.getTime())
            : 0;

        const [agentClaimed] = await tx
          .update(agentRuns)
          .set({
            status: payload.status,
            controlState: payload.status === "CANCELLED" ? "CANCEL_REQUESTED" : "RUNNING",
            pausedAt: null,
            totalPausedMs: existingAgent.totalPausedMs + extraPausedMs,
            completedAt: now,
            exitCode: payload.exitCode,
            error: payload.error,
            opencodeSessionId: payload.opencodeSessionId ?? undefined,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cacheReadTokens,
            cacheWriteTokens,
            costUsd,
            pricingTier,
          })
          .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .returning();

        if (agentClaimed) {
          await tx
            .update(agentRunCommands)
            .set({ status: "SUPERSEDED" })
            .where(and(eq(agentRunCommands.agentRunId, runId), inArray(agentRunCommands.status, ["PENDING", "ACKED"])));

          let createdReview: ReviewRow | null = null;
          if (agentClaimed.agent === "REVIEWER" && payload.status === "COMPLETED") {
            const reviewOut = payload.review ?? {
              verdict: "REJECT" as Verdict,
              findings: [{ severity: "CRITICAL" as const, message: "Reviewer completed without structured review output" }],
            };
            const [revRow] = await tx
              .insert(reviews)
              .values({
                taskId: agentClaimed.taskId,
                stageId: agentClaimed.stageId,
                stageVisit: agentClaimed.stageVisit,
                agentRunId: agentClaimed.id,
                reviewerId: agentClaimed.reviewerId ?? "reviewer",
                verdict: reviewOut.verdict,
                findings: reviewOut.findings,
              })
              .returning();
            createdReview = revRow ?? null;
          }
          return { kind: "agent" as const, row: agentClaimed, createdReview };
        }
      }

      const [testClaimed] = await tx
        .update(testRuns)
        .set({
          status: payload.status,
          completedAt: now,
          exitCode: payload.exitCode,
          passed: payload.testSummary?.passed ?? null,
          failed: payload.testSummary?.failed ?? null,
          skipped: payload.testSummary?.skipped ?? null,
          durationMs: payload.durationMs ?? null,
          summaryMarkdown: payload.testSummary?.summaryMarkdown ?? null,
          error: payload.error,
          coverageChecked: payload.testSummary?.coverageChecked ?? false,
          generatedSpecPath: payload.testSummary?.generatedSpecPath ?? null,
        })
        .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
        .returning();

      if (testClaimed) {
        return { kind: "test" as const, row: testClaimed };
      }
      return null;
    });

    const specProjectId = this.activeRunSpecs.get(runId)?.projectId;
    this.missingOrExitedSince.delete(runId);
    this.activeRunSpecs.delete(runId);

    if (!claimed) {
      // Run was already settled (duplicate callback, reconciler, or CANCELLED by stop).
      // Flush any buffered logs safely if present, without modifying run status or advancing the task.
      if (this.logBuffers.has(runId)) {
        const [cancelledAgent] = await this.deps.db
          .select({ taskId: agentRuns.taskId, stageId: agentRuns.stageId })
          .from(agentRuns)
          .where(eq(agentRuns.id, runId))
          .limit(1);
        if (cancelledAgent) {
          await this.flushLogBufferArtifact(cancelledAgent.taskId, cancelledAgent.stageId, runId, true).catch(() => undefined);
        } else {
          const [cancelledTest] = await this.deps.db
            .select({ taskId: testRuns.taskId, stageId: testRuns.stageId })
            .from(testRuns)
            .where(eq(testRuns.id, runId))
            .limit(1);
          if (cancelledTest) {
            await this.flushLogBufferArtifact(cancelledTest.taskId, cancelledTest.stageId, runId, false).catch(() => undefined);
          } else {
            this.logBuffers.delete(runId);
          }
        }
      }
      return;
    }

    const taskId = claimed.row.taskId;
    const execRef = claimed.row.executionRef;
    if (claimed.row.sandboxId) {
      await this.sandboxManager.onRunCompleted(claimed.row.sandboxId, runId).catch(() => undefined);
    } else if (execRef) {
      const existingStop = this.pendingStopTimers.get(execRef);
      if (existingStop) {
        clearTimeout(existingStop.timer);
      }
      const stopTimer = setTimeout(() => {
        this.pendingStopTimers.delete(execRef);
        void this.stopExecutionTracked(taskId, execRef);
      }, 1500);
      stopTimer.unref?.();
      this.pendingStopTimers.set(execRef, { taskId, timer: stopTimer });
    }

    await this.flushLogBufferArtifact(
      taskId,
      claimed.row.stageId,
      runId,
      claimed.kind === "agent",
    ).catch(() => undefined);

    if (claimed.kind === "agent") {
      const reconciled = reconcileAgentRunUsage(claimed.row);
      if (
        reconciled.inputTokens > 0 ||
        reconciled.outputTokens > 0 ||
        reconciled.reasoningTokens > 0 ||
        reconciled.cacheReadTokens > 0 ||
        reconciled.cacheWriteTokens > 0 ||
        reconciled.costUsd !== null
      ) {
        this.deps.bus.usage(taskId, runId, reconciled, specProjectId);
      }
    }

    await this.withTaskChain(taskId, async () => {
      const task = await this.deps.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
        .then((r) => r[0]);
      if (!task || task.status === "FAILED" || task.status === "COMPLETED") {
        return;
      }
      if (task.stageId !== claimed.row.stageId || task.stageVisit !== claimed.row.stageVisit) {
        return;
      }

      const runtime = await this.deps.registry.forProject(task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === task.stageId);
      if (!stage) {
        await failTask(
          task.id,
          `Stage "${task.stageId}" missing from configSnapshot`,
          this.deps.db,
          this.deps.bus,
          { stageId: task.stageId, stageVisit: task.stageVisit },
        );
        return;
      }

      if (claimed.kind === "agent") {
        await this.handleAgentRunCompleted(task, runtime, config, stage, claimed.row, payload, claimed.createdReview);
      } else {
        await this.handleTestRunCompleted(task, runtime, config, stage, claimed.row, payload);
      }
    });
  }

  private async flushLogBufferArtifact(
    taskId: string,
    stageId: string,
    runId: string,
    isAgent: boolean,
  ): Promise<void> {
    const buf = this.logBuffers.get(runId);
    this.logBuffers.delete(runId);
    if (!buf || buf.chunks.length === 0) return;

    const existing = await this.deps.db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, taskId),
          eq(artifacts.type, "LOG"),
          isAgent ? eq(artifacts.agentRunId, runId) : eq(artifacts.testRunId, runId),
        ),
      )
      .limit(1);
    if (existing.length > 0) return;

    const key = `tasks/${taskId}/runs/${runId}/run.log`;
    const stored = await this.deps.artifacts.put(key, buf.chunks.join(""), "text/plain; charset=utf-8");
    await this.deps.db.insert(artifacts).values({
      taskId,
      stageId,
      agentRunId: isAgent ? runId : null,
      testRunId: isAgent ? null : runId,
      type: "LOG",
      name: "run.log",
      storageKey: stored.storageKey,
      contentType: stored.contentType,
      sizeBytes: stored.sizeBytes,
    });
  }

  // ---- Stage Completion Handlers ------------------------------------------

  private async handleAgentRunCompleted(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    run: AgentRunRow,
    payload: WorkerCompletePayload,
    createdReview: ReviewRow | null,
  ): Promise<void> {
    const runKind = RunKindSchema.parse(run.agent);

    if (runKind === "REVIEWER") {
      await this.deps.bus.emit(
        task.id,
        payload.status === "COMPLETED" ? "AGENT_RUN_COMPLETED" : "AGENT_RUN_FAILED",
        {
          agentRunId: run.id,
          agent: runKind,
          reviewerId: run.reviewerId,
          status: payload.status,
        },
        task.projectId,
      );

      if (createdReview) {
        await this.deps.bus.emit(
          task.id,
          "REVIEW_COMPLETED",
          {
            reviewId: createdReview.id,
            reviewerId: createdReview.reviewerId,
            verdict: createdReview.verdict,
            findingCount: createdReview.findings.length,
          },
          task.projectId,
        );
      }

      await this.evaluateAgentReviewSettlement(task, config, stage);
      return;
    }

    if (payload.status !== "COMPLETED") {
      await this.deps.bus.emit(
        task.id,
        "AGENT_RUN_FAILED",
        { agentRunId: run.id, agent: runKind, status: payload.status, error: payload.error },
        task.projectId,
      );
      await failTask(
        task.id,
        payload.error ?? `${runKind} ${payload.status}`,
        this.deps.db,
        this.deps.bus,
        { stageId: stage.id, stageVisit: task.stageVisit },
      );
      return;
    }

    await this.deps.bus.emit(
      task.id,
      "AGENT_RUN_COMPLETED",
      {
        agentRunId: run.id,
        agent: runKind,
        status: payload.status,
        ...(runKind === "DEVELOPER"
          ? {
              commitSha: payload.commitSha ?? null,
              commandResults: payload.commandResults.map((c) => ({
                name: c.name,
                command: c.command,
                passed: c.passed,
                exitCode: c.exitCode,
                durationMs: c.durationMs,
                optional: c.optional ?? false,
              })),
            }
          : {}),
      },
      task.projectId,
    );

    if (runKind === "PLANNER" && stage.kind === "PLANNING") {
      const planner = payload.planner;
      if (planner?.question && planner.question.text.trim().length > 0) {
        const [q] = await this.deps.db
          .insert(questions)
          .values({
            taskId: task.id,
            stageId: stage.id,
            stageVisit: task.stageVisit,
            agentRunId: run.id,
            text: planner.question.text.trim(),
            options: planner.question.options ?? null,
            status: "PENDING",
          })
          .returning();
        await this.deps.bus.emit(
          task.id,
          "QUESTION_CREATED",
          { question: toQuestionDto(q!) },
          task.projectId,
        );
        await setStatus(task, "WAITING", { agent: "PLANNER" }, this.deps.db, this.deps.bus);
        return;
      }

      if (planner?.plan && planner.plan.trim().length > 0) {
        const [updatedTask] = await this.deps.db
          .update(tasks)
          .set({ plan: planner.plan.trim(), pendingFeedback: null, updatedAt: new Date() })
          .where(
            and(
              eq(tasks.id, task.id),
              eq(tasks.stageId, task.stageId),
              eq(tasks.stageVisit, task.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return;

        if (stage.requireApproval) {
          const [ap] = await this.deps.db
            .insert(approvals)
            .values({
              taskId: task.id,
              stageId: stage.id,
              stageVisit: task.stageVisit,
              status: "PENDING",
            })
            .returning();
          await this.deps.bus.emit(
            task.id,
            "APPROVAL_REQUESTED",
            { approvalId: ap!.id, stageId: stage.id, stageVisit: task.stageVisit },
            task.projectId,
          );
          await setStatus(updatedTask, "WAITING", { approvalId: ap!.id }, this.deps.db, this.deps.bus);
          return;
        }
        await this.advanceToNextStage(updatedTask, runtime, config);
        return;
      }

      await failTask(
        task.id,
        "Planner completed without returning a plan or clarifying question",
        this.deps.db,
        this.deps.bus,
        { stageId: stage.id, stageVisit: task.stageVisit },
      );
      return;
    }

    if (runKind === "DEVELOPER" && stage.kind === "DEVELOPMENT") {
      const branchName = task.branchName;
      if (!branchName) {
        await failTask(
          task.id,
          "Developer completed without branchName",
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        );
        return;
      }

      const token = this.requireGitHubToken(runtime);
      const prBody = renderPrDescription({
        task,
        plan: task.plan,
        changedFiles: payload.changedFiles,
        commandResults: payload.commandResults,
        controlPlaneUrl: this.controlPlanePublicUrl,
      });

      const prRef = await runtime.vcs.createOrUpdatePr(
        {
          owner: runtime.project.owner,
          repo: runtime.project.repo,
          head: branchName,
          base: runtime.project.defaultBranch,
          title: task.title,
          body: prBody,
        },
        token,
      );

      // Re-verify task was not stopped/failed while VCS call was in flight
      const [updatedTask] = await this.deps.db
        .update(tasks)
        .set({
          pullRequestNumber: prRef.number,
          pullRequestUrl: prRef.url,
          pendingFeedback: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.stageId, task.stageId),
            eq(tasks.stageVisit, task.stageVisit),
            notInArray(tasks.status, ["FAILED", "COMPLETED"]),
          ),
        )
        .returning();
      if (!updatedTask) return;

      if (prRef.created) {
        await this.deps.bus.emit(
          task.id,
          "PR_CREATED",
          { number: prRef.number, url: prRef.url, branch: branchName },
          task.projectId,
        );
      }

      await this.advanceToNextStage(updatedTask, runtime, config);
      return;
    }

    if (runKind === "TEST_WRITER" && stage.kind === "VERIFY_COMPONENT") {
      await this.deps.bus.emit(
        task.id,
        "VERIFY_COVERAGE_DECIDED",
        {
          componentId: stage.componentId,
          covered: Boolean(payload.testSummary?.generatedSpecPath),
          generatedSpecPath: payload.testSummary?.generatedSpecPath ?? null,
          rationale: payload.testSummary?.summaryMarkdown ?? null,
        },
        task.projectId,
      );
      const freshTask = await getTask(task.id, this.deps.db, this.deps.bus);
      if (
        !freshTask ||
        (freshTask.status !== "RUNNING" && freshTask.status !== "PAUSED") ||
        freshTask.stageId !== stage.id ||
        freshTask.stageVisit !== task.stageVisit
      ) {
        return;
      }
      const runningTask =
        freshTask.status === "PAUSED"
          ? await setStatus(freshTask, "RUNNING", {}, this.deps.db, this.deps.bus)
          : freshTask;
      await this.launchVerifyRun(runningTask, runtime, config, stage, payload.testSummary?.generatedSpecPath ?? null);
    }
  }

  private async handleTestRunCompleted(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    run: TestRunRow,
    payload: WorkerCompletePayload,
  ): Promise<void> {
    const passed = payload.status === "COMPLETED" && (payload.exitCode ?? 1) === 0;

    if (stage.kind === "VERIFY_COMPONENT") {
      await this.deps.bus.emit(
        task.id,
        "VERIFY_COMPLETED",
        {
          testRunId: run.id,
          componentId: stage.componentId,
          status: payload.status,
          passed,
          exitCode: payload.exitCode,
        },
        task.projectId,
      );

      if (task.pullRequestNumber) {
        const runArtifacts = await this.deps.db
          .select()
          .from(artifacts)
          .where(eq(artifacts.testRunId, run.id))
          .orderBy(asc(artifacts.createdAt));

        const commentBody = renderVerificationComment({
          stageName: stage.name,
          componentId: stage.componentId,
          testRun: run,
          commandResults: payload.commandResults,
          artifacts: runArtifacts,
          controlPlaneUrl: this.controlPlanePublicUrl,
        });

        const token = runtime.secrets.GITHUB_TOKEN ?? "";
        if (token || env.SDLC_FAKES) {
          const posted = await runtime.vcs
            .commentOnPr(
              {
                owner: runtime.project.owner,
                repo: runtime.project.repo,
                pullNumber: task.pullRequestNumber,
                body: commentBody,
              },
              token || "fake-token",
            )
            .catch(() => null);
          if (posted) {
            await this.deps.bus.emit(
              task.id,
              "PR_COMMENT_POSTED",
              { url: posted.url, testRunId: run.id },
              task.projectId,
            );
          }
        }
      }

      if (passed) {
        await this.advanceToNextStage(task, runtime, config);
        return;
      }

      const feedback = this.formatFailureFeedback(stage.name, run, payload.commandResults, payload.error);
      await this.handleRejectToDevOrFail(task, runtime, config, stage, feedback);
      return;
    }

    if (stage.kind === "COMMAND_GATE") {
      await this.deps.bus.emit(
        task.id,
        "COMMAND_GATE_COMPLETED",
        {
          testRunId: run.id,
          stageId: stage.id,
          status: payload.status,
          passed,
          exitCode: payload.exitCode,
        },
        task.projectId,
      );

      if (passed) {
        await this.advanceToNextStage(task, runtime, config);
        return;
      }

      const feedback = this.formatFailureFeedback(stage.name, run, payload.commandResults, payload.error);
      await this.handleRejectToDevOrFail(task, runtime, config, stage, feedback);
    }
  }

  private async evaluateAgentReviewSettlement(
    task: TaskRow,
    config: ProjectConfigV3,
    stage: StageConfig,
  ): Promise<void> {
    if (stage.kind !== "AGENT_REVIEW") return;

    type SettlementOutcome =
      | { kind: "noop" }
      | { kind: "paused"; fromTask: TaskRow }
      | { kind: "failed"; fromTask: TaskRow; updatedTask: TaskRow; error: string }
      | {
          kind: "completed";
          fromTask: TaskRow;
          updatedTask: TaskRow;
          targetStage: StageConfig | null;
          stageCompletedPayload: Record<string, unknown>;
        }
      | {
          kind: "rejected_to_dev";
          fromTask: TaskRow;
          updatedTask: TaskRow;
          devStage: Extract<StageConfig, { kind: "DEVELOPMENT" }>;
          rejectorCount: number;
        };

    const outcome: SettlementOutcome = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);

      const [freshTask] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .for("update")
        .limit(1);

      if (
        !freshTask ||
        freshTask.status === "FAILED" ||
        freshTask.status === "COMPLETED" ||
        freshTask.stageId !== stage.id ||
        freshTask.stageVisit !== task.stageVisit
      ) {
        return { kind: "noop" };
      }

      const allRunsInVisit = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, freshTask.id),
            eq(agentRuns.stageId, stage.id),
            eq(agentRuns.stageVisit, freshTask.stageVisit),
            eq(agentRuns.agent, "REVIEWER"),
          ),
        );

      const runsInVisit = allRunsInVisit.filter((r) => r.status !== "CANCELLED");

      if (runsInVisit.some((r) => isActiveRun(r.status))) {
        const anyRunning = runsInVisit.some((r) => r.status === "QUEUED" || r.status === "RUNNING");
        const anyPaused = runsInVisit.some((r) => r.status === "PAUSED");
        if (!anyRunning && anyPaused && freshTask.status === "RUNNING") {
          await tx
            .update(tasks)
            .set({ status: "PAUSED", updatedAt: new Date() })
            .where(and(eq(tasks.id, freshTask.id), eq(tasks.status, "RUNNING")));
          return { kind: "paused", fromTask: freshTask };
        }
        return { kind: "noop" };
      }

      const failedRun = runsInVisit.find((r) => r.status === "FAILED" || r.status === "TIMED_OUT");
      if (failedRun) {
        const error = failedRun.error ?? `Reviewer ${failedRun.reviewerId ?? ""} ${failedRun.status}`;
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({ status: "FAILED", error, updatedAt: now })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return { kind: "failed", fromTask: freshTask, updatedTask, error };
      }

      const liveReviewerIds = new Set(runsInVisit.map((r) => r.reviewerId ?? ""));
      const cancelledUnreplaced = allRunsInVisit.find(
        (r) => r.status === "CANCELLED" && !liveReviewerIds.has(r.reviewerId ?? ""),
      );
      if (cancelledUnreplaced) {
        const error =
          cancelledUnreplaced.error ?? `Reviewer ${cancelledUnreplaced.reviewerId ?? ""} was cancelled`;
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({ status: "FAILED", error, updatedAt: now })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return { kind: "failed", fromTask: freshTask, updatedTask, error };
      }

      const visitReviews = await tx
        .select()
        .from(reviews)
        .where(
          and(
            eq(reviews.taskId, freshTask.id),
            eq(reviews.stageId, stage.id),
            eq(reviews.stageVisit, freshTask.stageVisit),
          ),
        )
        .orderBy(asc(reviews.createdAt));

      const rejected = visitReviews.filter((r) => r.verdict === "REJECT");

      if (rejected.length === 0 || stage.onReject === "human_review") {
        const currentIdx = config.pipeline.findIndex((s) => s.id === stage.id);
        let targetStage: StageConfig | null = null;
        if (rejected.length === 0) {
          targetStage = currentIdx !== -1 && currentIdx + 1 < config.pipeline.length ? config.pipeline[currentIdx + 1]! : null;
        } else {
          targetStage =
            config.pipeline.find((s, i) => i > currentIdx && s.kind === "HUMAN_REVIEW") ??
            (currentIdx !== -1 && currentIdx + 1 < config.pipeline.length ? config.pipeline[currentIdx + 1]! : null);
        }

        const now = new Date();
        const visit = targetStage ? await nextStageVisit(freshTask.id, targetStage.id, tx) : 1;
        const [updatedTask] = await tx
          .update(tasks)
          .set({
            stageId: targetStage ? targetStage.id : "DONE",
            stageKind: targetStage ? targetStage.kind : "DONE",
            stageVisit: visit,
            status: targetStage ? "RUNNING" : "COMPLETED",
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };

        const stageCompletedPayload: Record<string, unknown> =
          rejected.length === 0
            ? { stageId: stage.id, stageKind: stage.kind, stageVisit: freshTask.stageVisit, verdict: "PASS" }
            : {
                stageId: stage.id,
                stageKind: stage.kind,
                stageVisit: freshTask.stageVisit,
                verdict: "REJECT",
                routedTo: "HUMAN_REVIEW",
              };

        return {
          kind: "completed",
          fromTask: freshTask,
          updatedTask,
          targetStage,
          stageCompletedPayload,
        };
      }

      if (stage.onReject === "reject_to_dev") {
        const devStage = this.findPrecedingDevelopmentStage(config.pipeline, stage.id);
        if (!devStage) {
          const error = "AGENT_REVIEW rejected but no earlier DEVELOPMENT stage exists";
          const now = new Date();
          const [updatedTask] = await tx
            .update(tasks)
            .set({ status: "FAILED", error, updatedAt: now })
            .where(
              and(
                eq(tasks.id, freshTask.id),
                eq(tasks.stageId, stage.id),
                eq(tasks.stageVisit, freshTask.stageVisit),
                notInArray(tasks.status, ["FAILED", "COMPLETED"]),
              ),
            )
            .returning();
          if (!updatedTask) return { kind: "noop" };
          return { kind: "failed", fromTask: freshTask, updatedTask, error };
        }

        const feedback = formatReviewRejectFeedback("Agent Review requested changes", rejected);
        const visit = await nextStageVisit(freshTask.id, devStage.id, tx);
        const prevCounts = freshTask.rejectCounts ?? {};
        const nextCounts = {
          ...prevCounts,
          [stage.id]: (prevCounts[stage.id] ?? 0) + 1,
        };
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({
            stageId: devStage.id,
            stageKind: devStage.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: feedback,
            rejectCounts: nextCounts,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return {
          kind: "rejected_to_dev",
          fromTask: freshTask,
          updatedTask,
          devStage,
          rejectorCount: rejected.length,
        };
      }

      // stage.onReject === "fail"
      const error = formatReviewRejectFeedback(`Agent Review "${stage.name}" rejected`, rejected);
      const now = new Date();
      const [updatedTask] = await tx
        .update(tasks)
        .set({ status: "FAILED", error, updatedAt: now })
        .where(
          and(
            eq(tasks.id, freshTask.id),
            eq(tasks.stageId, stage.id),
            eq(tasks.stageVisit, freshTask.stageVisit),
            notInArray(tasks.status, ["FAILED", "COMPLETED"]),
          ),
        )
        .returning();
      if (!updatedTask) return { kind: "noop" };
      return { kind: "failed", fromTask: freshTask, updatedTask, error };
    });

    if (outcome.kind === "noop") return;

    if (outcome.kind === "paused") {
      await this.deps.bus.emit(
        outcome.fromTask.id,
        "TASK_STATUS_CHANGED",
        {
          status: "PAUSED",
          from: outcome.fromTask.status,
          to: "PAUSED",
          stageId: stage.id,
          stageKind: stage.kind,
          stageVisit: outcome.fromTask.stageVisit,
        },
        outcome.fromTask.projectId,
      );
      return;
    }

    if (outcome.kind === "failed") {
      await this.emitTaskFailedEvents(outcome.fromTask, outcome.error);
      return;
    }

    const runtime = await this.deps.registry.forProject(outcome.updatedTask.projectId);

    if (outcome.kind === "completed") {
      await this.deps.bus.emit(
        outcome.fromTask.id,
        "STAGE_COMPLETED",
        outcome.stageCompletedPayload,
        outcome.fromTask.projectId,
      );
      await emitStageTransitionEvents(
        outcome.fromTask,
        {
          stageId: outcome.updatedTask.stageId,
          stageKind: outcome.updatedTask.stageKind as StageConfig["kind"] | "DONE",
          stageVisit: outcome.updatedTask.stageVisit,
          status: outcome.updatedTask.status,
        },
        this.deps.bus,
      );
      if (!outcome.targetStage) {
        await this.deps.bus.emit(
          outcome.fromTask.id,
          "TASK_STATUS_CHANGED",
          {
            status: "COMPLETED",
            from: outcome.fromTask.status,
            to: "COMPLETED",
            stageId: "DONE",
            stageKind: "DONE",
          },
          outcome.fromTask.projectId,
        );
        return;
      }
      await this.dispatchStage(outcome.updatedTask, runtime, config);
      return;
    }

    await this.deps.bus.emit(
      outcome.fromTask.id,
      "STAGE_REJECTED_TO_DEV",
      {
        fromStageId: stage.id,
        toStageId: outcome.devStage.id,
        stageVisit: outcome.fromTask.stageVisit,
        rejectorCount: outcome.rejectorCount,
      },
      outcome.fromTask.projectId,
    );
    await emitStageTransitionEvents(
      outcome.fromTask,
      {
        stageId: outcome.devStage.id,
        stageKind: "DEVELOPMENT",
        stageVisit: outcome.updatedTask.stageVisit,
        status: "RUNNING",
      },
      this.deps.bus,
    );
    await this.dispatchStage(outcome.updatedTask, runtime, config);
  }

  private async emitTaskFailedEvents(fromTask: TaskRow, error: string): Promise<void> {
    await this.deps.bus.emit(
      fromTask.id,
      "TASK_STATUS_CHANGED",
      {
        status: "FAILED",
        from: fromTask.status,
        to: "FAILED",
        stageId: fromTask.stageId,
        stageKind: fromTask.stageKind,
        stageVisit: fromTask.stageVisit,
      },
      fromTask.projectId,
    );
    await this.deps.bus.emit(
      fromTask.id,
      "TASK_FAILED",
      {
        stageId: fromTask.stageId,
        stageKind: fromTask.stageKind,
        stageVisit: fromTask.stageVisit,
        error,
      },
      fromTask.projectId,
    );
  }

  private async handleRejectToDevOrFail(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" | "COMMAND_GATE" | "GITHUB_CHECKS" }>,
    feedback: string,
  ): Promise<void> {
    const usedLoops = task.rejectCounts?.[stage.id] ?? 0;
    if (stage.onFailure === "reject_to_dev" && usedLoops < stage.maxRejectLoops) {
      const devStage = this.findPrecedingDevelopmentStage(config.pipeline, stage.id);
      if (devStage) {
        const transitioned = await this.jumpToStage(task, runtime, config, devStage, {
          pendingFeedback: feedback,
          incrementRejectForStageId: stage.id,
          beforeDispatch: async () => {
            await this.deps.bus.emit(
              task.id,
              "STAGE_REJECTED_TO_DEV",
              {
                fromStageId: stage.id,
                toStageId: devStage.id,
                loop: usedLoops + 1,
                maxRejectLoops: stage.maxRejectLoops,
              },
              task.projectId,
            );
          },
        });
        if (transitioned) return;
      }
    }

    await failTask(task.id, feedback, this.deps.db, this.deps.bus, {
      stageId: stage.id,
      stageVisit: task.stageVisit,
    });
  }

  // ---- Stage Progression & Dispatch ---------------------------------------

  private findPrecedingDevelopmentStage(
    pipeline: readonly StageConfig[],
    currentStageId: string,
  ): Extract<StageConfig, { kind: "DEVELOPMENT" }> | null {
    const currentIdx = pipeline.findIndex((s) => s.id === currentStageId);
    const limit = currentIdx === -1 ? pipeline.length : currentIdx;
    for (let i = limit - 1; i >= 0; i -= 1) {
      const s = pipeline[i];
      if (s?.kind === "DEVELOPMENT") return s;
    }
    return null;
  }

  private async advanceToNextStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
  ): Promise<void> {
    const idx = config.pipeline.findIndex((s) => s.id === task.stageId);
    if (idx === -1) {
      await failTask(task.id, `Stage "${task.stageId}" not found in pipeline`, this.deps.db, this.deps.bus, {
        stageId: task.stageId,
        stageVisit: task.stageVisit,
      });
      return;
    }

    if (idx + 1 >= config.pipeline.length) {
      const claimed = await this.deps.db.transaction(async (tx) => {
        await acquireTaskLock(tx, task.id);
        const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update").limit(1);
        if (!fresh) return null;
        if (fresh.stageId !== task.stageId || fresh.stageVisit !== task.stageVisit) return null;
        if (fresh.status === "FAILED" || fresh.status === "COMPLETED") return null;
        const updated = await transitionStageInTx(
          fresh,
          { stageId: "DONE", stageKind: "DONE", stageVisit: 1, status: "COMPLETED" },
          {},
          tx,
        );
        return updated ? { prev: fresh, updated } : null;
      });
      if (!claimed) return;
      await emitStageTransitionEvents(
        claimed.prev,
        { stageId: "DONE", stageKind: "DONE", stageVisit: 1, status: "COMPLETED" },
        this.deps.bus,
      );
      await this.deps.bus.emit(
        task.id,
        "TASK_STATUS_CHANGED",
        { status: "COMPLETED", from: claimed.prev.status, to: "COMPLETED", stageId: "DONE", stageKind: "DONE" },
        task.projectId,
      );
      const hasMainPreview = await this.deps.db
        .select({ id: taskPreviews.id })
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.taskId, task.id),
            eq(taskPreviews.isMain, true),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .limit(1)
        .then((rows) => rows.length > 0);
      if (!hasMainPreview) {
        await this.sandboxManager.stopSandboxForTask(task.id, "Task completed", { saveHandoff: false }).catch(() => undefined);
      }
      return;
    }

    const nextStage = config.pipeline[idx + 1]!;
    await this.jumpToStage(task, runtime, config, nextStage);
  }

  private async jumpToStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    targetStage: StageConfig,
    options?: {
      pendingFeedback?: string | null;
      incrementRejectForStageId?: string;
      allowFromFailed?: boolean;
      beforeDispatch?: () => Promise<void>;
    },
  ): Promise<boolean> {
    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update").limit(1);
      if (!fresh) return null;
      if (fresh.stageId !== task.stageId || fresh.stageVisit !== task.stageVisit) return null;
      if (!options?.allowFromFailed && (fresh.status === "FAILED" || fresh.status === "COMPLETED")) {
        return null;
      }
      if (options?.allowFromFailed && fresh.status !== "FAILED") {
        return null;
      }

      const visit = await nextStageVisit(fresh.id, targetStage.id, tx);
      const extraPatch: Partial<typeof tasks.$inferInsert> = {};
      if (options?.pendingFeedback !== undefined) {
        extraPatch.pendingFeedback = options.pendingFeedback;
      }
      if (options?.incrementRejectForStageId) {
        const prevCounts = fresh.rejectCounts ?? {};
        extraPatch.rejectCounts = {
          ...prevCounts,
          [options.incrementRejectForStageId]: (prevCounts[options.incrementRejectForStageId] ?? 0) + 1,
        };
      }

      const updated = await transitionStageInTx(
        fresh,
        {
          stageId: targetStage.id,
          stageKind: targetStage.kind,
          stageVisit: visit,
          status: "RUNNING",
        },
        extraPatch,
        tx,
        { allowFromFailed: options?.allowFromFailed },
      );
      return updated ? { prev: fresh, updated } : null;
    });

    if (!claimed) return false;
    await emitStageTransitionEvents(
      claimed.prev,
      {
        stageId: targetStage.id,
        stageKind: targetStage.kind,
        stageVisit: claimed.updated.stageVisit,
        status: "RUNNING",
      },
      this.deps.bus,
    );
    if (options?.beforeDispatch) {
      await options.beforeDispatch();
    }
    await this.dispatchStage(claimed.updated, runtime, config);
    return true;
  }

  async dispatchStage(task: TaskRow, providedRuntime?: ProjectRuntime, providedConfig?: ProjectConfigV3): Promise<void> {
    const runtime = providedRuntime ?? (await this.deps.registry.forProject(task.projectId));
    const config = providedConfig ?? parseSnapshotConfig(task.configSnapshot) ?? runtime.config;

    if (task.stageKind === "TODO" || task.stageKind === "DONE") return;

    const stage = config.pipeline.find((s) => s.id === task.stageId);
    if (!stage) {
      await failTask(task.id, `Stage "${task.stageId}" missing from pipeline`, this.deps.db, this.deps.bus);
      return;
    }

    switch (stage.kind) {
      case "PLANNING":
        await this.dispatchPlanning(task, runtime, config, stage);
        break;
      case "DEVELOPMENT":
        await this.dispatchDevelopment(task, runtime, config, stage);
        break;
      case "VERIFY_COMPONENT":
        await this.dispatchVerifyComponent(task, runtime, config, stage);
        break;
      case "COMMAND_GATE":
        await this.dispatchCommandGate(task, runtime, config, stage);
        break;
      case "GITHUB_CHECKS":
        await this.dispatchGitHubChecks(task, runtime, config, stage);
        break;
      case "AGENT_REVIEW":
        await this.dispatchAgentReview(task, runtime, config, stage);
        break;
      case "HUMAN_REVIEW":
        await this.dispatchHumanReview(task, runtime, config, stage);
        break;
      case "DEPLOY":
        await this.dispatchDeploy(task, runtime, config, stage);
        break;
    }
  }

  private async dispatchPlanning(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "PLANNING" }>,
  ): Promise<void> {
    const [pendingQ] = await this.deps.db
      .select()
      .from(questions)
      .where(
        and(
          eq(questions.taskId, task.id),
          eq(questions.stageId, stage.id),
          eq(questions.stageVisit, task.stageVisit),
          eq(questions.status, "PENDING"),
        ),
      )
      .limit(1);
    if (pendingQ) {
      await setStatus(task, "WAITING", { agent: "PLANNER" }, this.deps.db, this.deps.bus);
      return;
    }

    const [latestAp] = await this.deps.db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.taskId, task.id),
          eq(approvals.stageId, stage.id),
          eq(approvals.stageVisit, task.stageVisit),
        ),
      )
      .orderBy(desc(approvals.createdAt))
      .limit(1);
    if (latestAp?.status === "PENDING") {
      await setStatus(task, "WAITING", { approvalId: latestAp.id }, this.deps.db, this.deps.bus);
      return;
    }
    if (latestAp?.status === "APPROVED") {
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    await this.launchAgentRun(task, runtime, config, stage, {
      runKind: "PLANNER",
      model: runtime.models.fast,
      reviewerId: null,
      componentId: null,
      allowedBranch: null,
    });
  }

  private async dispatchDevelopment(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "DEVELOPMENT" }>,
  ): Promise<void> {
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await updateTask(activeTask.id, { branchName }, this.deps.db);
    }

    await this.launchAgentRun(activeTask, runtime, config, stage, {
      runKind: "DEVELOPER",
      model: runtime.models.developer,
      reviewerId: null,
      componentId: null,
      allowedBranch: activeTask.branchName,
    });
  }

  private async dispatchVerifyComponent(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" }>,
  ): Promise<void> {
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await updateTask(activeTask.id, { branchName }, this.deps.db);
    }

    const comp = config.components.find((c) => c.id === stage.componentId);
    if (!comp || !comp.verify) {
      await failTask(
        activeTask.id,
        `Component "${stage.componentId}" or its verify config was not found`,
        this.deps.db,
        this.deps.bus,
      );
      return;
    }

    const coverage = comp.verify.coverage;
    if (coverage?.enabled && coverage.writeTestsOnMiss) {
      const [existingWriter] = await this.deps.db
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, activeTask.id),
            eq(agentRuns.stageId, stage.id),
            eq(agentRuns.stageVisit, activeTask.stageVisit),
            eq(agentRuns.agent, "TEST_WRITER"),
            ne(agentRuns.status, "CANCELLED"),
          ),
        )
        .limit(1);

      if (!existingWriter) {
        const changedFiles = await this.resolveChangedFiles(activeTask, runtime);
        const testDirPrefix = coverage.testDir === "." ? "" : `${coverage.testDir.replace(/\/+$/, "")}/`;
        const alreadyHasSpec = (changedFiles ?? []).some(
          (f) =>
            (!testDirPrefix || f.startsWith(testDirPrefix)) &&
            /\.(?:spec|test|e2e)\.[a-z]+$/i.test(f),
        );

        if (!alreadyHasSpec) {
          await this.launchAgentRun(activeTask, runtime, config, stage, {
            runKind: "TEST_WRITER",
            model: runtime.models.developer,
            reviewerId: null,
            componentId: comp.id,
            allowedBranch: activeTask.branchName,
          });
          return;
        }
      }
    }

    await this.launchVerifyRun(activeTask, runtime, config, stage, null);
  }

  private async dispatchCommandGate(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "COMMAND_GATE" }>,
  ): Promise<void> {
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await updateTask(activeTask.id, { branchName }, this.deps.db);
    }

    const runId = randomUUID();
    const commandSummary = stage.commands.map((c) => c.command).join(" && ");

    const inserted = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, activeTask.id);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, activeTask.id)).for("update").limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== activeTask.stageVisit
      ) {
        return null;
      }
      const attempt = await nextTestAttempt(fresh.id, tx);
      await tx.insert(testRuns).values({
        id: runId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        componentId: null,
        command: commandSummary,
        status: "RUNNING",
        attempt,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!inserted) return;
    activeTask = inserted.fresh;
    const attempt = inserted.attempt;

    const spec = this.assembleRunSpec({
      runId,
      runKind: "COMMAND_GATE",
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: null,
      model: null,
    });
    this.activeRunSpecs.set(runId, spec);

    const runToken = mintRunTokenForStage(
      {
        runId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: "COMMAND_GATE",
        runKind: "COMMAND_GATE",
        allowedBranch: activeTask.branchName,
      },
      this.deps.runTokenSecret,
    );

    await this.deps.bus.emit(
      activeTask.id,
      "COMMAND_GATE_STARTED",
      { testRunId: runId, stageId: stage.id, commands: stage.commands.map((c) => c.command) },
      activeTask.projectId,
    );

    await this.launchExecution(runId, "test", activeTask, runtime, config, stage, spec, runToken);
  }

  private async dispatchGitHubChecks(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  ): Promise<void> {
    let activeTask = task;
    const branchName = activeTask.branchName;
    if (!branchName) {
      await failTask(
        activeTask.id,
        "GITHUB_CHECKS requires a task branch (run DEVELOPMENT first)",
        this.deps.db,
        this.deps.bus,
        { stageId: stage.id, stageVisit: activeTask.stageVisit },
      );
      return;
    }

    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      await failTask(
        activeTask.id,
        "GITHUB_CHECKS requires GITHUB_TOKEN in Project Settings",
        this.deps.db,
        this.deps.bus,
        { stageId: stage.id, stageVisit: activeTask.stageVisit },
      );
      return;
    }

    if (activeTask.pullRequestNumber == null) {
      try {
        const prBody = renderPrDescription({
          task: activeTask,
          plan: activeTask.plan,
          changedFiles: [],
          commandResults: [],
          controlPlaneUrl: this.controlPlanePublicUrl,
        });
        const prRef = await runtime.vcs.createOrUpdatePr(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            head: branchName,
            base: runtime.project.defaultBranch,
            title: activeTask.title,
            body: prBody,
          },
          token,
        );
        activeTask = await updateTask(
          activeTask.id,
          { pullRequestNumber: prRef.number, pullRequestUrl: prRef.url },
          this.deps.db,
        );
        if (prRef.created) {
          await this.deps.bus.emit(
            activeTask.id,
            "PR_CREATED",
            { number: prRef.number, url: prRef.url },
            activeTask.projectId,
          );
        }
      } catch (err) {
        await failTask(
          activeTask.id,
          `GITHUB_CHECKS could not open pull request: ${errorMessage(err)}`,
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        );
        return;
      }
    }

    let existingRun = await this.deps.db
      .select()
      .from(testRuns)
      .where(
        and(
          eq(testRuns.taskId, activeTask.id),
          eq(testRuns.stageId, stage.id),
          eq(testRuns.stageVisit, activeTask.stageVisit),
          inArray(testRuns.status, ["QUEUED", "RUNNING"]),
        ),
      )
      .orderBy(desc(testRuns.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    if (!existingRun) {
      let headSha: string | null = null;
      try {
        headSha = await runtime.vcs.getBranchHeadSha(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            branch: branchName,
          },
          token,
        );
      } catch (err) {
        await failTask(
          activeTask.id,
          `GITHUB_CHECKS failed to resolve branch SHA for "${branchName}": ${errorMessage(err)}`,
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        );
        return;
      }

      if (!headSha) {
        await failTask(
          activeTask.id,
          `Branch "${branchName}" was not found on GitHub`,
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        );
        return;
      }

      const runId = randomUUID();
      const commandSummary = describeGitHubChecksCommand(stage);
      const inserted = await this.deps.db.transaction(async (tx) => {
        await acquireTaskLock(tx, activeTask.id);
        const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, activeTask.id)).for("update").limit(1);
        if (
          !fresh ||
          fresh.status !== "RUNNING" ||
          fresh.stageId !== stage.id ||
          fresh.stageVisit !== activeTask.stageVisit
        ) {
          return null;
        }
        const attempt = await nextTestAttempt(fresh.id, tx);
        const [row] = await tx
          .insert(testRuns)
          .values({
            id: runId,
            taskId: fresh.id,
            stageId: stage.id,
            stageVisit: fresh.stageVisit,
            componentId: null,
            command: commandSummary,
            status: "RUNNING",
            attempt,
            executionRef: `${GITHUB_CHECKS_REF_PREFIX}${headSha}`,
            startedAt: new Date(),
          })
          .returning();
        return { fresh, row: row ?? null };
      });

      if (!inserted || !inserted.row) return;
      activeTask = inserted.fresh;
      existingRun = inserted.row;

      await this.deps.bus.emit(
        activeTask.id,
        "GITHUB_CHECKS_STARTED",
        { testRunId: existingRun.id, stageId: stage.id, headSha },
        activeTask.projectId,
      );
    }

    await this.evaluateGitHubChecksStage(activeTask, runtime, config, stage);
  }

  private async evaluateGitHubChecksStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  ): Promise<void> {
    const run = await this.deps.db
      .select()
      .from(testRuns)
      .where(
        and(
          eq(testRuns.taskId, task.id),
          eq(testRuns.stageId, stage.id),
          eq(testRuns.stageVisit, task.stageVisit),
          eq(testRuns.status, "RUNNING"),
        ),
      )
      .orderBy(desc(testRuns.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    if (!run) return;

    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      const msg = "GITHUB_CHECKS requires GITHUB_TOKEN in Project Settings";
      await this.deps.db
        .update(testRuns)
        .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
        .where(eq(testRuns.id, run.id));
      await failTask(task.id, msg, this.deps.db, this.deps.bus, {
        stageId: stage.id,
        stageVisit: task.stageVisit,
      });
      return;
    }

    let headSha = extractHeadShaFromRef(run.executionRef);
    if (!headSha && task.branchName) {
      headSha = await runtime.vcs
        .getBranchHeadSha(
          { owner: runtime.project.owner, repo: runtime.project.repo, branch: task.branchName },
          token,
        )
        .catch(() => null);
    }
    if (!headSha) {
      const msg = "GITHUB_CHECKS could not determine commit SHA for branch";
      await this.deps.db
        .update(testRuns)
        .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
        .where(eq(testRuns.id, run.id));
      await failTask(task.id, msg, this.deps.db, this.deps.bus, {
        stageId: stage.id,
        stageVisit: task.stageVisit,
      });
      return;
    }

    const startedMs = (run.startedAt ?? task.stageEnteredAt).getTime();
    const elapsedMs = Math.max(0, Date.now() - startedMs);

    let checks;
    try {
      checks = await runtime.vcs.listCommitChecks(
        { owner: runtime.project.owner, repo: runtime.project.repo, ref: headSha },
        token,
      );
    } catch (err) {
      const errMsg = errorMessage(err);
      if (elapsedMs > stage.timeoutSec * 1000) {
        const msg = `GITHUB_CHECKS failed querying GitHub checks after ${stage.timeoutSec}s: ${errMsg}`;
        await this.deps.db
          .update(testRuns)
          .set({ status: "TIMED_OUT", exitCode: 1, durationMs: elapsedMs, error: msg, completedAt: new Date() })
          .where(eq(testRuns.id, run.id));
        await this.deps.bus.emit(
          task.id,
          "GITHUB_CHECKS_COMPLETED",
          { testRunId: run.id, stageId: stage.id, status: "TIMED_OUT", error: msg },
          task.projectId,
        );
        await this.handleRejectToDevOrFail(task, runtime, config, stage, msg);
      } else {
        console.warn(`[workflow] listCommitChecks(${task.id}) failed (will retry): ${errMsg}`);
      }
      return;
    }

    const evalRes = evaluateGitHubChecks(checks, stage, elapsedMs, headSha);

    if (evalRes.state === "PENDING") {
      await this.deps.db
        .update(testRuns)
        .set({
          passed: evalRes.passed,
          failed: evalRes.failed,
          skipped: evalRes.skipped,
          durationMs: elapsedMs,
          summaryMarkdown: evalRes.summaryMarkdown,
        })
        .where(eq(testRuns.id, run.id));
      if (evalRes.summaryMarkdown !== run.summaryMarkdown) {
        await this.deps.bus.emit(
          task.id,
          "GITHUB_CHECKS_UPDATED",
          {
            testRunId: run.id,
            stageId: stage.id,
            passed: evalRes.passed,
            failed: evalRes.failed,
            skipped: evalRes.skipped,
          },
          task.projectId,
        );
      }
      return;
    }

    if (evalRes.state === "PASSED") {
      await this.deps.db
        .update(testRuns)
        .set({
          status: "COMPLETED",
          exitCode: 0,
          passed: evalRes.passed,
          failed: evalRes.failed,
          skipped: evalRes.skipped,
          durationMs: elapsedMs,
          summaryMarkdown: evalRes.summaryMarkdown,
          error: null,
          completedAt: new Date(),
        })
        .where(eq(testRuns.id, run.id));
      await this.deps.bus.emit(
        task.id,
        "GITHUB_CHECKS_COMPLETED",
        {
          testRunId: run.id,
          stageId: stage.id,
          status: "COMPLETED",
          passed: evalRes.passed,
          failed: evalRes.failed,
          skipped: evalRes.skipped,
        },
        task.projectId,
      );
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    const finalRunStatus = evalRes.state === "TIMED_OUT" ? ("TIMED_OUT" as const) : ("FAILED" as const);
    await this.deps.db
      .update(testRuns)
      .set({
        status: finalRunStatus,
        exitCode: 1,
        passed: evalRes.passed,
        failed: evalRes.failed,
        skipped: evalRes.skipped,
        durationMs: elapsedMs,
        summaryMarkdown: evalRes.summaryMarkdown,
        error: evalRes.error,
        completedAt: new Date(),
      })
      .where(eq(testRuns.id, run.id));
    await this.deps.bus.emit(
      task.id,
      "GITHUB_CHECKS_COMPLETED",
      {
        testRunId: run.id,
        stageId: stage.id,
        status: finalRunStatus,
        passed: evalRes.passed,
        failed: evalRes.failed,
        skipped: evalRes.skipped,
        error: evalRes.error,
      },
      task.projectId,
    );
    await this.handleRejectToDevOrFail(task, runtime, config, stage, evalRes.feedback);
  }

  private async dispatchAgentReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "AGENT_REVIEW" }>,
  ): Promise<void> {
    const changedFiles = await this.resolveChangedFiles(task, runtime);
    const affected = affectedComponents(config, changedFiles);
    const reviewersToRun = applicableReviewers(
      config,
      affected.map((c) => c.id),
      stage.reviewerIds,
    );

    if (reviewersToRun.length === 0) {
      await this.deps.bus.emit(
        task.id,
        "STAGE_COMPLETED",
        {
          stageId: stage.id,
          stageKind: stage.kind,
          stageVisit: task.stageVisit,
          skipped: true,
          reason: "No applicable reviewers for changed files",
        },
        task.projectId,
      );
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    // Pre-build prompts outside the transaction, then insert all reviewer agent_runs rows
    // atomically under acquireTaskLock so stop() cannot race and a fast-finishing
    // reviewer cannot observe an incomplete set of sibling runs.
    const promptsByReviewer = new Map<string, string | null>();
    for (const reviewer of reviewersToRun) {
      promptsByReviewer.set(
        reviewer.id,
        await this.buildPromptForStage(task, config, stage, "REVIEWER", reviewer.id),
      );
    }

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update").limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }

      let nextAttempt = await nextAgentAttempt(fresh.id, "REVIEWER", tx);
      const rows: Array<{ runId: string; reviewerId: string; attempt: number; prompt: string | null }> = [];
      const now = new Date();
      for (const reviewer of reviewersToRun) {
        const runId = randomUUID();
        const attempt = nextAttempt++;
        await tx.insert(agentRuns).values({
          id: runId,
          taskId: fresh.id,
          stageId: stage.id,
          stageVisit: fresh.stageVisit,
          agent: "REVIEWER",
          reviewerId: reviewer.id,
          componentId: null,
          status: "RUNNING",
          attempt,
          model: runtime.models.fast,
          startedAt: now,
        });
        rows.push({
          runId,
          reviewerId: reviewer.id,
          attempt,
          prompt: promptsByReviewer.get(reviewer.id) ?? null,
        });
      }
      return { fresh, rows };
    });

    if (!claimed) return;

    const prepared: Array<{
      runId: string;
      reviewerId: string;
      spec: RunSpec;
      runToken: string;
    }> = [];

    for (const item of claimed.rows) {
      const spec = this.assembleRunSpec({
        runId: item.runId,
        runKind: "REVIEWER",
        task: claimed.fresh,
        runtime,
        config,
        stage,
        stageVisit: claimed.fresh.stageVisit,
        attempt: item.attempt,
        agentPrompt: item.prompt,
        reviewerId: item.reviewerId,
        verifyComponentId: null,
        model: runtime.models.fast,
      });
      this.activeRunSpecs.set(item.runId, spec);

      const runToken = mintRunTokenForStage(
        {
          runId: item.runId,
          taskId: claimed.fresh.id,
          projectId: claimed.fresh.projectId,
          stageId: stage.id,
          stageKind: stage.kind,
          runKind: "REVIEWER",
          allowedBranch: claimed.fresh.branchName,
        },
        this.deps.runTokenSecret,
      );

      await this.deps.bus.emit(
        claimed.fresh.id,
        "AGENT_RUN_STARTED",
        {
          agentRunId: item.runId,
          stageId: stage.id,
          stageVisit: claimed.fresh.stageVisit,
          agent: "REVIEWER",
          reviewerId: item.reviewerId,
          componentId: null,
          attempt: item.attempt,
          model: runtime.models.fast,
        },
        claimed.fresh.projectId,
      );

      prepared.push({ runId: item.runId, reviewerId: item.reviewerId, spec, runToken });
    }

    for (const item of prepared) {
      await this.launchExecution(item.runId, "agent", claimed.fresh, runtime, config, stage, item.spec, item.runToken);
    }
  }

  private async dispatchHumanReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "HUMAN_REVIEW" }>,
  ): Promise<void> {
    const [existing] = await this.deps.db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.taskId, task.id),
          eq(approvals.stageId, stage.id),
          eq(approvals.stageVisit, task.stageVisit),
        ),
      )
      .orderBy(desc(approvals.createdAt))
      .limit(1);

    let approval = existing;
    if (!approval) {
      const [created] = await this.deps.db
        .insert(approvals)
        .values({
          taskId: task.id,
          stageId: stage.id,
          stageVisit: task.stageVisit,
          status: "PENDING",
        })
        .returning();
      approval = created!;
      await this.deps.bus.emit(
        task.id,
        "APPROVAL_REQUESTED",
        { approvalId: approval.id, stageId: stage.id, stageVisit: task.stageVisit },
        task.projectId,
      );
    }

    if (approval.status === "PENDING") {
      await setStatus(task, "WAITING", { approvalId: approval.id }, this.deps.db, this.deps.bus);
      if (!existing && config.preview?.enabled && config.preview.autoStartOnHumanReview && task.branchName) {
        void this.preview.startPreview(task.id).catch((err) => {
          console.warn(`[preview] auto-start skipped for task ${task.id}:`, err);
        });
      }
      return;
    }

    if (approval.status === "APPROVED") {
      await this.completeApprovedHumanReview(task, runtime, config, stage);
    }
  }

  private async dispatchDeploy(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "DEPLOY" }>,
  ): Promise<void> {
    const matchingTargets = config.deployTargets.filter((t) => stage.deployTargetIds.includes(t.id));
    if (matchingTargets.length === 0) {
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    let existingRows = await this.deps.db
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.taskId, task.id),
          eq(deployments.stageId, stage.id),
          eq(deployments.stageVisit, task.stageVisit),
        ),
      );

    if (existingRows.length === 0) {
      let commitSha = task.mergedCommitSha;
      if (!commitSha) {
        const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
        if (!token) {
          await failTask(
            task.id,
            "DEPLOY requires mergedCommitSha or GITHUB_TOKEN to read default branch SHA",
            this.deps.db,
            this.deps.bus,
          );
          return;
        }
        commitSha = await runtime.vcs.getDefaultBranchSha(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            defaultBranch: runtime.project.defaultBranch,
          },
          token,
        );
      }

      existingRows = await this.deps.db
        .insert(deployments)
        .values(
          matchingTargets.map((t) => ({
            taskId: task.id,
            stageId: stage.id,
            stageVisit: task.stageVisit,
            targetId: t.id,
            componentId: t.componentId,
            provider: t.provider,
            commitSha,
            url: t.config.url ?? t.config.healthUrl ?? null,
            status: "PENDING" as const,
          })),
        )
        .returning();
    }

    await this.evaluateDeployStage(task, runtime, config, { ignorePollInterval: true });
  }

  private async evaluateDeployStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    options?: { ignorePollInterval?: boolean },
  ): Promise<void> {
    const rows = await pollDeploymentsForStage(this.deps, task, runtime, options);
    if (rows.length === 0 || rows.every((d) => d.status === "LIVE")) {
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    const failed = rows.find((d) => d.status === "FAILED");
    if (failed) {
      await failTask(
        task.id,
        `Deployment of ${failed.targetId} (${failed.provider}) failed${failed.error ? `: ${failed.error}` : ""}`,
        this.deps.db,
        this.deps.bus,
      );
      return;
    }

    if (Date.now() - task.stageEnteredAt.getTime() > TIMEOUTS.DEPLOYMENT) {
      for (const d of rows.filter((row) => !isTerminalDeployment(row))) {
        await this.deps.db
          .update(deployments)
          .set({ status: "TIMED_OUT", error: "Deployment timed out after 15 minutes" })
          .where(eq(deployments.id, d.id));
        await this.deps.bus.emit(
          task.id,
          "DEPLOYMENT_UPDATED",
          {
            deploymentId: d.id,
            targetId: d.targetId,
            provider: d.provider,
            from: d.status,
            to: "TIMED_OUT",
          },
          task.projectId,
        );
      }
      await failTask(task.id, "Deployment not live within 15 minutes", this.deps.db, this.deps.bus);
    }
  }

  // ---- Run Launching Helpers ----------------------------------------------

  private async launchAgentRun(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    opts: {
      runKind: RunKind;
      model: string;
      reviewerId: string | null;
      componentId: string | null;
      allowedBranch: string | null;
    },
  ): Promise<void> {
    const runId = randomUUID();
    const prompt = await this.buildPromptForStage(task, config, stage, opts.runKind, opts.reviewerId);

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update").limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }
      const attempt = await nextAgentAttempt(fresh.id, opts.runKind, tx);
      await tx.insert(agentRuns).values({
        id: runId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        agent: opts.runKind,
        reviewerId: opts.reviewerId,
        componentId: opts.componentId,
        status: "RUNNING",
        attempt,
        model: opts.model,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!claimed) return;
    const activeTask = claimed.fresh;
    const attempt = claimed.attempt;

    const spec = this.assembleRunSpec({
      runId,
      runKind: opts.runKind,
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: prompt,
      reviewerId: opts.reviewerId,
      verifyComponentId: opts.componentId,
      model: opts.model,
    });
    this.activeRunSpecs.set(runId, spec);

    const runToken = mintRunTokenForStage(
      {
        runId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: stage.kind,
        runKind: opts.runKind,
        allowedBranch: activeTask.branchName ?? opts.allowedBranch,
      },
      this.deps.runTokenSecret,
    );

    await this.deps.bus.emit(
      activeTask.id,
      "AGENT_RUN_STARTED",
      {
        agentRunId: runId,
        stageId: stage.id,
        stageVisit: activeTask.stageVisit,
        agent: opts.runKind,
        reviewerId: opts.reviewerId,
        componentId: opts.componentId,
        attempt,
        model: opts.model,
      },
      activeTask.projectId,
    );

    await this.launchExecution(runId, "agent", activeTask, runtime, config, stage, spec, runToken);
  }

  private async launchVerifyRun(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" }>,
    generatedSpecPath: string | null,
  ): Promise<void> {
    const comp = config.components.find((c) => c.id === stage.componentId);
    const commandSummary = comp?.verify?.tests.map((t) => t.command).join(" && ") ?? "";
    const runId = randomUUID();

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update").limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }
      const attempt = await nextTestAttempt(fresh.id, tx);
      await tx.insert(testRuns).values({
        id: runId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        componentId: stage.componentId,
        command: commandSummary,
        status: "RUNNING",
        attempt,
        coverageChecked: Boolean(comp?.verify?.coverage?.enabled),
        generatedSpecPath,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!claimed) return;
    const activeTask = claimed.fresh;
    const attempt = claimed.attempt;
    const headSha = await this.loadLatestDevCommitSha(activeTask.id);

    const spec = this.assembleRunSpec({
      runId,
      runKind: "VERIFY",
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: stage.componentId,
      model: null,
      headSha,
    });
    this.activeRunSpecs.set(runId, spec);

    const runToken = mintRunTokenForStage(
      {
        runId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: "VERIFY_COMPONENT",
        runKind: "VERIFY",
        allowedBranch: activeTask.branchName,
      },
      this.deps.runTokenSecret,
    );

    await this.deps.bus.emit(
      activeTask.id,
      "VERIFY_STARTED",
      { testRunId: runId, stageId: stage.id, componentId: stage.componentId, attempt },
      activeTask.projectId,
    );

    await this.launchExecution(runId, "test", activeTask, runtime, config, stage, spec, runToken);
  }

  private async launchExecution(
    runId: string,
    kind: "agent" | "test",
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    spec: RunSpec,
    runToken: string,
  ): Promise<void> {
    this.inFlightLaunches.add(runId);
    try {
      const runSpecUrl = `${this.deps.workerControlPlaneUrl}/internal/runs/${runId}/spec`;
      if (this.sandboxManager.isEnabled()) {
        const sandbox = await this.sandboxManager.ensureSandbox(task, runtime, config, spec.repo.headSha ?? null);
        const updatedRows =
          kind === "agent"
            ? await this.deps.db
                .update(agentRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: agentRuns.id })
            : await this.deps.db
                .update(testRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: testRuns.id });

        if (updatedRows.length === 0) {
          await this.sandboxManager.onRunCompleted(sandbox.id, runId).catch(() => undefined);
          return;
        }

        await this.sandboxManager.dispatchRun(sandbox, { runId, runSpecUrl, runToken });
        return;
      }

      const handle = await this.deps.executionPlane.launch({
        runId,
        taskId: task.id,
        projectId: task.projectId,
        projectSlug: runtime.project.slug,
        stageId: stage.id,
        stageKind: stage.kind,
        image: config.runtime.image?.trim() || runtime.sandboxImage || env.SANDBOX_IMAGE,
        resources: config.runtime.resources,
        sidecars: stageNeedsRuntimeEnv(stage.kind) ? config.runtime.sidecars : [],
        env: config.runtime.env,
        resolvedSecrets: spec.resolvedSecrets,
        runSpecUrl,
        runToken,
      });

      const updatedRows =
        kind === "agent"
          ? await this.deps.db
              .update(agentRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: agentRuns.id })
          : await this.deps.db
              .update(testRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: testRuns.id });

      if (updatedRows.length === 0) {
        // Run was cancelled or settled while launch() was in flight; clean up container.
        await this.deps.executionPlane.stop(handle.executionRef).catch(() => undefined);
      }
    } catch (err) {
      const msg = errorMessage(err);
      const now = new Date();
      const updatedRows =
        kind === "agent"
          ? await this.deps.db
              .update(agentRuns)
              .set({ status: "FAILED", error: msg, completedAt: now })
              .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: agentRuns.id })
          : await this.deps.db
              .update(testRuns)
              .set({ status: "FAILED", error: msg, completedAt: now })
              .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: testRuns.id });
      this.activeRunSpecs.delete(runId);
      if (updatedRows.length > 0) {
        await failTask(task.id, `Failed to launch execution: ${msg}`, this.deps.db, this.deps.bus, {
          stageId: stage.id,
          stageVisit: task.stageVisit,
        });
      }
    } finally {
      this.inFlightLaunches.delete(runId);
    }
  }

  private async loadLatestDevCommitSha(taskId: string): Promise<string | undefined> {
    const devEvents = await this.deps.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
      .orderBy(desc(events.createdAt));

    for (const evt of devEvents) {
      const payload = evt.payload;
      if (payload.agent !== "DEVELOPER") continue;
      if (typeof payload.commitSha === "string" && /^[0-9a-f]{40}$/i.test(payload.commitSha)) {
        return payload.commitSha;
      }
      break;
    }
    return undefined;
  }

  private assembleRunSpec(input: {
    runId: string;
    runKind: RunKind;
    task: TaskRow;
    runtime: ProjectRuntime;
    config: ProjectConfigV3;
    stage: StageConfig;
    stageVisit: number;
    attempt: number;
    agentPrompt: string | null;
    reviewerId: string | null;
    verifyComponentId: string | null;
    model: string | null;
    headSha?: string;
  }): RunSpec {
    const base = this.deps.workerControlPlaneUrl;
    const { owner, repo, defaultBranch } = input.runtime.project;

    return RunSpecSchema.parse({
      runId: input.runId,
      runKind: input.runKind,
      taskId: input.task.id,
      projectId: input.task.projectId,
      stageId: input.stage.id,
      stageKind: input.stage.kind,
      stageVisit: input.stageVisit,
      attempt: input.attempt,
      repo: {
        owner,
        repo,
        defaultBranch,
        branchName: input.task.branchName,
        ...(input.headSha ? { headSha: input.headSha } : {}),
      },
      task: {
        title: input.task.title,
        description: input.task.description,
        plan: input.task.plan,
        pendingFeedback: input.task.pendingFeedback,
        pullRequestNumber: input.task.pullRequestNumber,
        pullRequestUrl: input.task.pullRequestUrl,
      },
      config: input.config,
      gitProxyUrl: `${base}/internal/proxy/git/${input.task.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      mcpProxyUrl: `${base}/internal/proxy/mcp`,
      artifactUploadUrl: `${base}/internal/runs/${input.runId}/artifacts`,
      logUrl: `${base}/internal/runs/${input.runId}/logs`,
      completeUrl: `${base}/internal/runs/${input.runId}/complete`,
      controlUrl: `${base}/internal/runs/${input.runId}/control`,
      stateUrl: `${base}/internal/runs/${input.runId}/state`,
      agentPrompt: input.agentPrompt,
      resolvedSecrets: buildWorkerResolvedSecrets(input.config, input.stage, input.runtime.secrets, input.runKind),
      componentIds: input.config.components.map((c) => c.id),
      commandGateCommands: input.stage.kind === "COMMAND_GATE" ? input.stage.commands : [],
      verifyComponentId: input.verifyComponentId,
      reviewerId: input.reviewerId,
      model: input.model,
    });
  }

  private async buildPromptForStage(
    task: TaskRow,
    config: ProjectConfigV3,
    stage: StageConfig,
    runKind: RunKind,
    reviewerId: string | null,
  ): Promise<string | null> {
    if (runKind === "PLANNER") {
      const answeredQs = await this.deps.db
        .select()
        .from(questions)
        .where(and(eq(questions.taskId, task.id), eq(questions.status, "ANSWERED")))
        .orderBy(asc(questions.createdAt));

      const sections = [`# Task: ${task.title}`, task.description || "(No description)"];
      if (answeredQs.length > 0) {
        sections.push("## Operator Clarifications");
        for (const q of answeredQs) {
          sections.push(`- Question: ${q.text}\n  Operator Answer: ${q.answer ?? ""}`);
        }
      }
      if (task.pendingFeedback) {
        sections.push(`## Operator Feedback\n${task.pendingFeedback}`);
      }
      return sections.join("\n\n");
    }

    if (runKind === "DEVELOPER") {
      const sections = [`# Task: ${task.title}`, task.description || "(No description)"];
      if (task.plan) sections.push(`## Approved Plan\n${task.plan}`);
      if (task.pendingFeedback) sections.push(`## Requested Changes / Failure Feedback\n${task.pendingFeedback}`);
      return sections.join("\n\n");
    }

    if (runKind === "TEST_WRITER") {
      const compId = stage.kind === "VERIFY_COMPONENT" ? stage.componentId : "";
      const sections = [
        `# Write Verification Test for: ${task.title}`,
        task.description || "(No description)",
        `Target component: ${compId}`,
      ];
      if (task.plan) sections.push(`## Plan\n${task.plan}`);
      return sections.join("\n\n");
    }

    if (runKind === "REVIEWER") {
      const reviewer: ReviewerConfig | undefined = config.reviewers.find((r) => r.id === reviewerId);
      const sections = [
        `# Review Task: ${task.title}`,
        task.description || "(No description)",
        reviewer ? `Reviewer: ${reviewer.name} (${reviewer.id})` : `Reviewer: ${reviewerId ?? "reviewer"}`,
      ];
      if (task.plan) sections.push(`## Plan\n${task.plan}`);
      const verificationSummary = await this.loadPipelineVerificationSummary(task.id);
      if (verificationSummary) sections.push(verificationSummary);
      return sections.join("\n\n");
    }

    return null;
  }

  private async loadPipelineVerificationSummary(taskId: string): Promise<string | null> {
    const devEvents = await this.deps.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
      .orderBy(desc(events.createdAt));

    let devChecks: RecordedCheckSummary[] = [];
    for (const evt of devEvents) {
      const payload = evt.payload;
      if (payload.agent !== "DEVELOPER" || !Array.isArray(payload.commandResults)) continue;
      devChecks = payload.commandResults.flatMap((item): RecordedCheckSummary[] => {
        if (typeof item !== "object" || item === null) return [];
        const rec = item as Record<string, unknown>;
        if (typeof rec.command !== "string" || typeof rec.passed !== "boolean" || typeof rec.exitCode !== "number") {
          return [];
        }
        return [
          {
            name: typeof rec.name === "string" ? rec.name : rec.command,
            command: rec.command,
            passed: rec.passed,
            exitCode: rec.exitCode,
            durationMs: typeof rec.durationMs === "number" ? rec.durationMs : null,
            optional: typeof rec.optional === "boolean" ? rec.optional : false,
          },
        ];
      });
      break;
    }

    const allTestRuns = await this.deps.db
      .select()
      .from(testRuns)
      .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["COMPLETED", "FAILED"])))
      .orderBy(desc(testRuns.createdAt));

    const latestByKey = new Map<string, TestRunRow>();
    for (const run of allTestRuns) {
      const key = `${run.stageId}:${run.componentId ?? ""}`;
      if (!latestByKey.has(key)) {
        latestByKey.set(key, run);
      }
    }

    return formatPipelineVerificationSummary(devChecks, [...latestByKey.values()]);
  }

  private async resolveChangedFiles(task: TaskRow, runtime: ProjectRuntime): Promise<string[] | null> {
    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) return null;

    if (task.pullRequestNumber) {
      const files = await runtime.vcs
        .getPullRequestFiles(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            pullNumber: task.pullRequestNumber,
          },
          token,
        )
        .catch(() => null);
      if (files && files.length > 0) return files;
    }

    if (task.branchName) {
      const files = await runtime.vcs
        .listChangedFilesOnBranch(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            base: runtime.project.defaultBranch,
            head: task.branchName,
          },
          token,
        )
        .catch(() => null);
      if (files && files.length > 0) return files;
    }

    return null;
  }

  private requireGitHubToken(runtime: ProjectRuntime): string {
    const token = runtime.secrets.GITHUB_TOKEN;
    if (token && token.trim().length > 0) return token;
    if (env.SDLC_FAKES) return "fake-token";
    throw new HttpError(
      422,
      `Missing encrypted GITHUB_TOKEN secret for ${runtime.project.owner}/${runtime.project.repo}. Add it in Project Settings.`,
    );
  }

  private formatFailureFeedback(
    stageName: string,
    run: TestRunRow,
    commandResults: readonly WorkerCommandResult[],
    error: string | null,
  ): string {
    const requiredFailed = commandResults.filter((c) => !c.passed && !c.optional);
    const failedCmds = requiredFailed.length > 0 ? requiredFailed : commandResults.filter((c) => !c.passed);
    const lines = [`Stage "${stageName}" failed:`];
    if (error) lines.push(error);
    for (const cmd of failedCmds) {
      lines.push(`- Command \`${cmd.command}\` (exit ${cmd.exitCode}): ${cmd.error ?? "failed"}`);
    }
    if (run.summaryMarkdown) {
      lines.push("", run.summaryMarkdown);
    }
    return tail(lines.join("\n"), 4_000);
  }

  // ---- Operator Actions ---------------------------------------------------

  async createTask(input: CreateTaskInput): Promise<TaskRow> {
    const runtime = await this.deps.registry.forProject(input.projectId);
    const { project, vcs } = runtime;
    if (project.archivedAt) {
      throw new HttpError(409, `Project "${project.name}" is archived. Restore it before creating tasks.`);
    }

    const id = randomUUID();
    const config = runtime.config;
    const configHash = project.configHash;

    if (input.pullRef) {
      const number = parseGitHubRef(input.pullRef);
      if (number == null) {
        throw new HttpError(400, `Could not parse PR reference "${input.pullRef}". Use a number or full PR URL.`);
      }
      const token = this.requireGitHubToken(runtime);
      const pr = await vcs.getPullRequest({ owner: project.owner, repo: project.repo, pullNumber: number }, token);
      if (pr.merged || pr.state !== "open") {
        throw new HttpError(422, `PR #${number} is ${pr.merged ? "merged" : pr.state}; only open PRs can be adopted.`);
      }
      await this.throwIfDuplicate(project.id, pr.number, undefined, input.force, pr.head);

      const [task] = await this.deps.db
        .insert(tasks)
        .values({
          id,
          projectId: project.id,
          title: pr.title.slice(0, 200),
          description: pr.body.slice(0, 10_000),
          stageId: "TODO",
          stageKind: "TODO",
          stageVisit: 1,
          status: "READY",
          branchName: pr.head,
          pullRequestNumber: pr.number,
          pullRequestUrl: pr.url,
          configHash,
          configSnapshot: config,
          stageEnteredAt: new Date(),
        })
        .returning();

      this.deps.bus.bindTaskProject(id, project.id);
      await vcs
        .commentOnPr(
          {
            owner: project.owner,
            repo: project.repo,
            pullNumber: pr.number,
            body: `SDLC task created: ${this.controlPlanePublicUrl}/tasks/${id}`,
          },
          token,
        )
        .catch(() => undefined);
      await this.emitTaskCreated(task!);
      return task!;
    }

    if (input.issueRef) {
      const number = parseGitHubRef(input.issueRef);
      if (number == null) {
        throw new HttpError(400, `Could not parse issue reference "${input.issueRef}". Use a number or full issue URL.`);
      }
      const token = this.requireGitHubToken(runtime);
      const issue = await vcs.getIssue({ owner: project.owner, repo: project.repo, issueNumber: number }, token);
      await this.throwIfDuplicate(project.id, undefined, issue.number, input.force);
      const title = issue.title.slice(0, 200);
      const branchName = renderBranchName(config.vcs.branchTemplate, id, title, issue.number);

      const [task] = await this.deps.db
        .insert(tasks)
        .values({
          id,
          projectId: project.id,
          title,
          description: issue.body.slice(0, 10_000),
          stageId: "TODO",
          stageKind: "TODO",
          stageVisit: 1,
          status: "READY",
          branchName,
          issueNumber: issue.number,
          issueUrl: issue.url,
          configHash,
          configSnapshot: config,
          stageEnteredAt: new Date(),
        })
        .returning();

      this.deps.bus.bindTaskProject(id, project.id);
      await vcs
        .commentOnIssue(
          {
            owner: project.owner,
            repo: project.repo,
            issueNumber: issue.number,
            body: `SDLC task created: ${this.controlPlanePublicUrl}/tasks/${id}`,
          },
          token,
        )
        .catch(() => undefined);
      await this.emitTaskCreated(task!);
      return task!;
    }

    if (!input.title) throw new HttpError(400, "title: Required");

    const [task] = await this.deps.db
      .insert(tasks)
      .values({
        id,
        projectId: project.id,
        title: input.title,
        description: input.description,
        stageId: "TODO",
        stageKind: "TODO",
        stageVisit: 1,
        status: "READY",
        configHash,
        configSnapshot: config,
        stageEnteredAt: new Date(),
      })
      .returning();

    this.deps.bus.bindTaskProject(id, project.id);
    await this.emitTaskCreated(task!);
    return task!;
  }

  private async emitTaskCreated(task: TaskRow): Promise<void> {
    const boardTask: BoardTask = {
      ...toTaskSummary(task),
      activeRunKind: null,
      activeReviewerId: null,
      activeComponentId: null,
      pendingQuestion: null,
      pendingApprovalId: null,
    };
    await this.deps.bus.emit(task.id, "TASK_CREATED", { task: boardTask }, task.projectId);
  }

  private async throwIfDuplicate(
    projectId: string,
    pullNumber?: number,
    issueNumber?: number,
    force?: boolean,
    branchName?: string,
  ): Promise<void> {
    const isPrOrBranch = pullNumber != null || Boolean(branchName);
    if (force && !isPrOrBranch) return;
    const conditions = [];
    if (pullNumber != null) conditions.push(eq(tasks.pullRequestNumber, pullNumber));
    if (issueNumber != null && !force) conditions.push(eq(tasks.issueNumber, issueNumber));
    if (branchName) conditions.push(eq(tasks.branchName, branchName));
    if (conditions.length === 0) return;

    const [existing] = await this.deps.db
      .select({ id: tasks.id, title: tasks.title, stageId: tasks.stageId })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), orConditions(conditions)))
      .limit(1);

    if (existing) {
      const ref =
        pullNumber != null ? `PR #${pullNumber}` : issueNumber != null ? `issue #${issueNumber}` : `branch ${branchName}`;
      const hint = isPrOrBranch
        ? " PR and branch ownership is exclusive (force cannot bypass it); retry or retry-with-new-branch the existing task instead."
        : " Pass force:true to create another anyway.";
      throw new HttpError(
        409,
        `A task for ${ref} already exists (${existing.title} · ${existing.stageId}).${hint}`,
        DUPLICATE_TASK_ERROR_CODE,
      );
    }
  }

  async activeTasks(projectId?: string): Promise<TaskRow[]> {
    const baseCond = activeTasksCondition();
    const cond = projectId ? and(eq(tasks.projectId, projectId), baseCond) : baseCond;
    return this.deps.db.select().from(tasks).where(cond).orderBy(asc(tasks.createdAt));
  }

  async start(taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const { updatedTask, firstStage, config, project } = await this.deps.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GLOBAL_START_LOCK_KEY})`);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      if (task.stageKind !== "TODO" || task.status !== "READY") {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .limit(1);
      if (!project) throw new HttpError(404, `Project not found: ${task.projectId}`);
      if (project.archivedAt) {
        throw new HttpError(409, `Project "${project.name}" is archived. Restore it before starting tasks.`);
      }

      const activeFilter = activeTasksCondition();

      const projectActive = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), activeFilter));

      const projectLimit = project.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS;
      if (projectActive.length >= projectLimit) {
        throw new HttpError(
          409,
          `Max task limit reached for ${project.name} (${projectActive.length} of ${projectLimit} active). Increase the limit in Settings to start more tasks.`,
          MAX_CONCURRENT_TASKS_ERROR_CODE,
        );
      }

      const globalActive = await tx.select({ id: tasks.id }).from(tasks).where(activeFilter);
      if (globalActive.length >= this.maxGlobalConcurrentTasks) {
        throw new HttpError(
          409,
          `Global host task limit reached (${globalActive.length} of ${this.maxGlobalConcurrentTasks} active across all projects).`,
          MAX_CONCURRENT_TASKS_ERROR_CODE,
        );
      }

      const config = ProjectConfigV3Schema.parse(project.config);
      const firstStage = config.pipeline[0];
      if (!firstStage) {
        throw new HttpError(409, `Project "${project.name}" pipeline has no stages.`);
      }
      const now = new Date();

      const [updated] = await tx
        .update(tasks)
        .set({
          configHash: project.configHash,
          configSnapshot: config,
          stageId: firstStage.id,
          stageKind: firstStage.kind,
          stageVisit: 1,
          status: "RUNNING",
          stageEnteredAt: now,
          error: null,
          updatedAt: now,
        })
        .where(and(eq(tasks.id, task.id), eq(tasks.stageKind, "TODO"), eq(tasks.status, "READY")))
        .returning();
      if (!updated) {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      return { updatedTask: updated, firstStage, config, project };
    });

    this.deps.bus.bindTaskProject(updatedTask.id, project.id);

    const runtime = await this.deps.registry.forProject(project.id);
    let currentTask = updatedTask;

    if (config.vcs.createIssueOnTask && !currentTask.issueNumber) {
      const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
      if (token) {
        try {
          const issue = await runtime.vcs.createIssue(
            {
              owner: project.owner,
              repo: project.repo,
              title: currentTask.title,
              body: `${currentTask.description || "_No description._"}\n\n---\nOpened by the SDLC control plane: ${this.controlPlanePublicUrl}/tasks/${currentTask.id}`,
            },
            token,
          );
          currentTask = await updateTask(
            currentTask.id,
            { issueNumber: issue.number, issueUrl: issue.url },
            this.deps.db,
          );
        } catch (err) {
          await failTask(
            currentTask.id,
            `Failed to create GitHub issue: ${errorMessage(err)}`,
            this.deps.db,
            this.deps.bus,
            { stageId: firstStage.id, stageVisit: 1 },
          );
          return requireTask(currentTask.id, this.deps.db, this.deps.bus);
        }
      }
    }

    await this.deps.bus.emit(
      currentTask.id,
      "TASK_STAGE_CHANGED",
      {
        fromStageId: "TODO",
        fromStageKind: "TODO",
        toStageId: firstStage.id,
        toStageKind: firstStage.kind,
        stageVisit: 1,
        status: "RUNNING",
      },
      project.id,
    );
    await this.deps.bus.emit(
      currentTask.id,
      "STAGE_ENTERED",
      { stageId: firstStage.id, stageKind: firstStage.kind, stageVisit: 1 },
      project.id,
    );

    await this.withTaskChain(currentTask.id, async () => {
      const fresh = await getTask(currentTask.id, this.deps.db, this.deps.bus);
      if (!fresh || fresh.status !== "RUNNING" || fresh.stageId !== firstStage.id || fresh.stageVisit !== 1) {
        return;
      }
      await this.dispatchStage(fresh, runtime, config);
    });
    return requireTask(currentTask.id, this.deps.db, this.deps.bus);
  }

  async retry(taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const preTask = await requireTask(taskId, this.deps.db, this.deps.bus);
    const runtime = await this.deps.registry.forProject(preTask.projectId);
    const config = parseSnapshotConfig(preTask.configSnapshot) ?? runtime.config;

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const retryable = retryAvailability(toTaskSummary(task));
      if (!retryable.allowed) throw new HttpError(409, retryable.reason);

      const now = new Date();

      if (task.stageKind === "DEPLOY") {
        await tx
          .update(deployments)
          .set({ status: "PENDING", error: null, lastPolledAt: null })
          .where(
            and(
              eq(deployments.taskId, taskId),
              eq(deployments.stageId, task.stageId),
              eq(deployments.stageVisit, task.stageVisit),
              inArray(deployments.status, ["FAILED", "TIMED_OUT"]),
            ),
          );
        const [updated] = await tx
          .update(tasks)
          .set({ status: "RUNNING", error: null, stageEnteredAt: now, updatedAt: now })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!updated) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "deploy" as const, prev: task, updated, approvedHumanStage: null };
      }

      if (task.stageKind === "HUMAN_REVIEW") {
        const [latestAp] = await tx
          .select()
          .from(approvals)
          .where(
            and(
              eq(approvals.taskId, taskId),
              eq(approvals.stageId, task.stageId),
              eq(approvals.stageVisit, task.stageVisit),
            ),
          )
          .orderBy(desc(approvals.createdAt))
          .limit(1);

        const [updated] = await tx
          .update(tasks)
          .set({ status: "RUNNING", error: null, updatedAt: now })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!updated) throw new HttpError(409, "Task state changed concurrently.");

        const stage = config.pipeline.find((s) => s.id === task.stageId);
        const approvedHumanStage =
          latestAp?.status === "APPROVED" && stage?.kind === "HUMAN_REVIEW" ? stage : null;
        return { mode: "human" as const, prev: task, updated, approvedHumanStage };
      }

      const nextVisit = await nextStageVisit(taskId, task.stageId, tx);
      const [updated] = await tx
        .update(tasks)
        .set({ status: "RUNNING", error: null, stageVisit: nextVisit, stageEnteredAt: now, updatedAt: now })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
        .returning();
      if (!updated) throw new HttpError(409, "Task state changed concurrently.");
      return { mode: "stage" as const, prev: task, updated, approvedHumanStage: null };
    });

    await this.deps.bus.emit(
      taskId,
      "TASK_RETRIED",
      { stageId: claimed.prev.stageId, stageKind: claimed.prev.stageKind, previousError: claimed.prev.error },
      claimed.prev.projectId,
    );

    if (claimed.mode === "deploy") {
      await this.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        { status: "RUNNING", from: "FAILED", to: "RUNNING", stageId: claimed.prev.stageId, stageKind: claimed.prev.stageKind },
        claimed.prev.projectId,
      );
      await this.withTaskChain(taskId, () => this.dispatchStage(claimed.updated, runtime, config));
      return requireTask(taskId, this.deps.db, this.deps.bus);
    }

    if (claimed.mode === "human") {
      if (claimed.approvedHumanStage) {
        const humanStage = claimed.approvedHumanStage;
        await this.withTaskChain(taskId, () =>
          this.completeApprovedHumanReview(claimed.updated, runtime, config, humanStage),
        );
      } else {
        await this.withTaskChain(taskId, () => this.dispatchStage(claimed.updated, runtime, config));
      }
      return requireTask(taskId, this.deps.db, this.deps.bus);
    }

    await this.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "RUNNING",
        from: "FAILED",
        to: "RUNNING",
        stageId: claimed.updated.stageId,
        stageKind: claimed.updated.stageKind,
        stageVisit: claimed.updated.stageVisit,
      },
      claimed.prev.projectId,
    );
    await this.withTaskChain(taskId, () => this.dispatchStage(claimed.updated, runtime, config));
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  /**
   * Retry with a fresh branch: generates `-r2` / `-r3` avoiding collision,
   * clears PR refs, resets to the DEVELOPMENT stage (`stageVisit + 1`), and dispatches DEVELOPMENT.
   */
  async retryWithNewBranch(taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const retryable = retryWithNewBranchAvailability(toTaskSummary(task));
    if (!retryable.allowed) throw new HttpError(409, retryable.reason);

    const runtime = await this.deps.registry.forProject(task.projectId);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const devStage =
      this.findPrecedingDevelopmentStage(config.pipeline, task.stageId) ??
      config.pipeline.find((s): s is Extract<StageConfig, { kind: "DEVELOPMENT" }> => s.kind === "DEVELOPMENT");

    if (!devStage) {
      throw new HttpError(409, "Pipeline has no DEVELOPMENT stage to retry on a new branch.");
    }

    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    let candidate = nextRetryBranchName(
      task.branchName,
      task.id,
      task.title,
      config.vcs.branchTemplate,
      task.issueNumber,
    );
    if (token) {
      for (let i = 0; i < 10; i += 1) {
        const exists = await runtime.vcs
          .branchExists({ owner: runtime.project.owner, repo: runtime.project.repo, branch: candidate }, token)
          .catch(() => false);
        if (!exists) break;
        candidate = nextRetryBranchName(candidate, task.id, task.title, config.vcs.branchTemplate, task.issueNumber);
      }
    }

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [fresh] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!fresh) throw new HttpError(404, "Task not found");
      const freshRetryable = retryWithNewBranchAvailability(toTaskSummary(fresh));
      if (!freshRetryable.allowed) throw new HttpError(409, freshRetryable.reason);

      const nextVisit = await nextStageVisit(fresh.id, devStage.id, tx);
      const updated = await transitionStageInTx(
        fresh,
        { stageId: devStage.id, stageKind: "DEVELOPMENT", stageVisit: nextVisit, status: "RUNNING" },
        {
          branchName: candidate,
          pullRequestNumber: null,
          pullRequestUrl: null,
        },
        tx,
        { allowFromFailed: true },
      );
      if (!updated) throw new HttpError(409, "Task state changed concurrently.");
      return { prev: fresh, updated };
    });

    await this.deps.bus.emit(
      taskId,
      "TASK_RETRIED",
      {
        stageId: claimed.prev.stageId,
        stageKind: claimed.prev.stageKind,
        previousError: claimed.prev.error,
        newBranch: candidate,
      },
      claimed.prev.projectId,
    );
    await emitStageTransitionEvents(
      claimed.prev,
      {
        stageId: devStage.id,
        stageKind: "DEVELOPMENT",
        stageVisit: claimed.updated.stageVisit,
        status: "RUNNING",
      },
      this.deps.bus,
    );

    await this.withTaskChain(taskId, () => this.dispatchStage(claimed.updated, runtime, config));
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async sendBackToDevelopment(taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const config = parseSnapshotConfig(task.configSnapshot);
    const sendable = sendBackAvailability(toTaskSummary(task), { configSnapshot: config });
    if (!sendable.allowed) throw new HttpError(409, sendable.reason);

    const runtime = await this.deps.registry.forProject(task.projectId);
    const effectiveConfig = config ?? runtime.config;
    const devStage = this.findPrecedingDevelopmentStage(effectiveConfig.pipeline, task.stageId);
    if (!devStage) {
      throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to send back to.");
    }

    let feedback = "Sent back to Development by operator.";
    if (task.stageKind === "AGENT_REVIEW") {
      const cycleReviews = await reviewsForLatestReviewCycle(task.id, this.deps.db);
      feedback = formatReviewRejectFeedback("Sent back to Development by operator", cycleReviews);
    } else {
      const [latestTr] = await this.deps.db
        .select()
        .from(testRuns)
        .where(and(eq(testRuns.taskId, task.id), ne(testRuns.status, "CANCELLED")))
        .orderBy(desc(testRuns.createdAt))
        .limit(1);
      if (latestTr) {
        feedback = latestTr.summaryMarkdown || latestTr.error || `Stage ${task.stageId} failed (exit ${latestTr.exitCode ?? "?"}).`;
      }
    }

    const transitioned = await this.withTaskChain(taskId, () =>
      this.jumpToStage(task, runtime, effectiveConfig, devStage, {
        pendingFeedback: feedback,
        allowFromFailed: true,
      }),
    );
    if (!transitioned) {
      throw new HttpError(409, "Task state changed concurrently.");
    }
    await this.preview.stopPreview(taskId, "Sent back to Development").catch(() => undefined);
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async pauseTask(taskId: string, input: PauseTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const result = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot pause a ${requested.status} Agent Run.`);
        }
        if (requested.status === "PAUSED") {
          throw new HttpError(409, "Agent Run is already PAUSED.");
        }
      }

      const avail = pauseAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) =>
          (r.status === "QUEUED" || r.status === "RUNNING") &&
          (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No active Agent Run matched pause request.");
      }

      const createdCommands: Array<{ runId: string; commandId: string; sandboxId: string | null }> = [];
      for (const run of targets) {
        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind: "PAUSE",
            status: "PENDING",
          })
          .returning();

        await tx
          .update(agentRuns)
          .set({ controlState: "PAUSE_REQUESTED" })
          .where(eq(agentRuns.id, run.id));

        if (cmd) createdCommands.push({ runId: run.id, commandId: cmd.id, sandboxId: run.sandboxId });
      }

      return { task, createdCommands };
    });

    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.sandboxManager.sendRunControl(item.sandboxId, {
          type: "RUN_CONTROL",
          runId: item.runId,
          commandId: item.commandId,
          kind: "PAUSE",
        });
      }
      await this.deps.bus.emit(
        taskId,
        "AGENT_PAUSE_REQUESTED",
        { agentRunId: item.runId, commandId: item.commandId },
        result.task.projectId,
      );
    }

    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async resumeTask(taskId: string, input: ResumeTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const result = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot resume a ${requested.status} Agent Run.`);
        }
        if (requested.status !== "PAUSED") {
          throw new HttpError(409, `Agent Run is ${requested.status}, not PAUSED.`);
        }
      }

      const avail = resumeAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) => r.status === "PAUSED" && (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No PAUSED Agent Run matched resume request.");
      }

      const createdCommands: Array<{ runId: string; commandId: string; sandboxId: string | null }> = [];
      for (const run of targets) {
        await tx
          .update(agentRunCommands)
          .set({ status: "SUPERSEDED" })
          .where(
            and(
              eq(agentRunCommands.agentRunId, run.id),
              eq(agentRunCommands.kind, "PAUSE"),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          );

        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind: "RESUME",
            status: "PENDING",
          })
          .returning();

        await tx
          .update(agentRuns)
          .set({ controlState: "RUNNING" })
          .where(eq(agentRuns.id, run.id));

        if (cmd) createdCommands.push({ runId: run.id, commandId: cmd.id, sandboxId: run.sandboxId });
      }

      return { task, createdCommands };
    });

    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.sandboxManager.sendRunControl(item.sandboxId, {
          type: "RUN_CONTROL",
          runId: item.runId,
          commandId: item.commandId,
          kind: "RESUME",
        });
      }
    }

    // Note: worker polls GET /control and sends POST /state { state: "RUNNING" },
    // which emits AGENT_RUN_RESUMED and TASK_STATUS_CHANGED post-commit.
    return result.task;
  }

  async steerTask(taskId: string, input: SteerTaskInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const result = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot steer a ${requested.status} Agent Run.`);
        }
      }

      const avail = steerAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) =>
          (r.status === "QUEUED" || r.status === "RUNNING" || r.status === "PAUSED") &&
          (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No active or paused Agent Run matched steer request.");
      }
      if (!input.agentRunId && targets.length > 1) {
        throw new HttpError(
          409,
          "Multiple active Agent Runs exist; specify agentRunId to steer a specific run.",
        );
      }

      const createdCommands: Array<{
        runId: string;
        commandId: string;
        kind: "STEER" | "PAUSE_AND_STEER";
        sandboxId: string | null;
      }> = [];
      for (const run of targets) {
        const kind =
          input.pauseFirst || run.status !== "PAUSED" ? ("PAUSE_AND_STEER" as const) : ("STEER" as const);
        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind,
            message: input.message,
            status: "PENDING",
          })
          .returning();

        if (run.status === "PAUSED" || run.controlState === "PAUSE_REQUESTED") {
          await tx
            .update(agentRunCommands)
            .set({ status: "SUPERSEDED" })
            .where(
              and(
                eq(agentRunCommands.agentRunId, run.id),
                eq(agentRunCommands.kind, "PAUSE"),
                inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
              ),
            );
          await tx
            .update(agentRuns)
            .set({ controlState: "RUNNING" })
            .where(eq(agentRuns.id, run.id));
        }

        if (cmd) createdCommands.push({ runId: run.id, commandId: cmd.id, kind, sandboxId: run.sandboxId });
      }

      return { task, createdCommands };
    });

    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.sandboxManager.sendRunControl(item.sandboxId, {
          type: "RUN_CONTROL",
          runId: item.runId,
          commandId: item.commandId,
          kind: item.kind,
          message: input.message,
        });
      }
      await this.deps.bus.emit(
        taskId,
        "AGENT_STEER_REQUESTED",
        {
          agentRunId: item.runId,
          commandId: item.commandId,
          kind: item.kind,
          message: input.message,
        },
        result.task.projectId,
      );
    }

    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async getWorkerControl(runId: string): Promise<WorkerControlResponse | null> {
    if (!isUuid(runId)) return null;
    const [run] = await this.deps.db
      .select({ id: agentRuns.id, controlState: agentRuns.controlState })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!run) return null;

    const commands = await this.deps.db
      .select()
      .from(agentRunCommands)
      .where(
        and(
          eq(agentRunCommands.agentRunId, runId),
          inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
        ),
      )
      .orderBy(asc(agentRunCommands.seq));

    return {
      controlState: run.controlState,
      commands: commands.map(toAgentRunCommandDto),
      maxIdlePauseMs: env.MAX_PAUSED_RUN_MIN * 60_000,
    };
  }

  async handleWorkerState(runId: string, report: WorkerStateReport): Promise<void> {
    if (!isUuid(runId)) return;

    const committed = await this.deps.db.transaction(async (tx) => {
      // Take the per-task advisory lock BEFORE the agent_runs row lock to match
      // the ordering in pauseTask/resumeTask/steerTask. Taking the row lock
      // first here deadlocks (40P01) against a concurrent operator action that
      // already holds the advisory lock and is waiting for this row.
      const [runRef] = await tx
        .select({ taskId: agentRuns.taskId })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1);
      if (!runRef) return null;

      await acquireTaskLock(tx, runRef.taskId);

      const [run] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .for("update")
        .limit(1);
      if (!run || !isActiveRun(run.status)) return null;

      const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for("update").limit(1);
      if (!task) return null;

      const now = new Date();
      const ackIds = report.ackedCommandIds.filter(isUuid);
      const applyIds = report.appliedCommandIds.filter(isUuid);

      if (ackIds.length > 0) {
        await tx
          .update(agentRunCommands)
          .set({ status: "ACKED", ackedAt: now })
          .where(
            and(
              eq(agentRunCommands.agentRunId, runId),
              inArray(agentRunCommands.id, ackIds),
              eq(agentRunCommands.status, "PENDING"),
            ),
          );
      }

      let appliedCommands: AgentRunCommandRow[] = [];
      if (applyIds.length > 0) {
        appliedCommands = await tx
          .update(agentRunCommands)
          .set({ status: "APPLIED", ackedAt: sql`coalesce(${agentRunCommands.ackedAt}, now())`, appliedAt: now })
          .where(
            and(
              eq(agentRunCommands.agentRunId, runId),
              inArray(agentRunCommands.id, applyIds),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          )
          .returning();
      }

      const inputTokens = Math.max(run.inputTokens, report.usage?.inputTokens ?? 0);
      const outputTokens = Math.max(run.outputTokens, report.usage?.outputTokens ?? 0);
      const reasoningTokens = Math.max(run.reasoningTokens, report.usage?.reasoningTokens ?? 0);
      const cacheReadTokens = Math.max(run.cacheReadTokens, report.usage?.cacheReadTokens ?? 0);
      const cacheWriteTokens = Math.max(run.cacheWriteTokens, report.usage?.cacheWriteTokens ?? 0);

      const maxInput = Math.max(inputTokens, run.proxyInputTokens);
      const maxOutput = Math.max(outputTokens, run.proxyOutputTokens);
      const maxReasoning = Math.max(reasoningTokens, run.proxyReasoningTokens);
      const maxCacheRead = Math.max(cacheReadTokens, run.proxyCacheReadTokens);
      const maxCacheWrite = Math.max(cacheWriteTokens, run.proxyCacheWriteTokens);

      const pricingTier = classifyPricingTier(run.model);
      const computedCost = computeCostUsd(
        {
          inputTokens: maxInput,
          outputTokens: maxOutput,
          reasoningTokens: maxReasoning,
          cacheReadTokens: maxCacheRead,
          cacheWriteTokens: maxCacheWrite,
        },
        getCachedModelPricing(run.model),
        pricingTier,
      );
      const costUsd =
        pricingTier === "free"
          ? 0
          : pricingTier === "go"
            ? null
            : (computedCost ?? report.usage?.costUsd ?? run.costUsd ?? null);

      const patch: Partial<typeof agentRuns.$inferInsert> = {
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
        pricingTier,
      };
      if (report.opencodeSessionId) {
        patch.opencodeSessionId = report.opencodeSessionId;
      }

      let pausedNow = false;
      let resumedNow = false;
      let nextTaskStatus: "RUNNING" | "PAUSED" | null = null;
      const prevTaskStatus = task.status;

      if (report.state === "PAUSED" && run.status !== "PAUSED") {
        patch.status = "PAUSED";
        patch.controlState = "PAUSED";
        patch.pausedAt = now;
        pausedNow = true;

        const siblingRuns = await tx
          .select({ id: agentRuns.id, status: agentRuns.status })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.taskId, task.id),
              eq(agentRuns.stageId, task.stageId),
              eq(agentRuns.stageVisit, task.stageVisit),
              ne(agentRuns.id, run.id),
            ),
          );
        const anyOtherRunning = siblingRuns.some((r) => r.status === "QUEUED" || r.status === "RUNNING");
        if (!anyOtherRunning && task.status === "RUNNING") {
          await tx.update(tasks).set({ status: "PAUSED", updatedAt: now }).where(eq(tasks.id, task.id));
          nextTaskStatus = "PAUSED";
        }
      } else if (report.state === "RUNNING" && run.status === "PAUSED") {
        const pausedDelta = run.pausedAt ? Math.max(0, now.getTime() - run.pausedAt.getTime()) : 0;
        patch.status = "RUNNING";
        patch.controlState = "RUNNING";
        patch.pausedAt = null;
        patch.totalPausedMs = Math.max(report.totalPausedMs ?? 0, run.totalPausedMs + pausedDelta);
        resumedNow = true;

        if (task.status === "PAUSED") {
          await tx.update(tasks).set({ status: "RUNNING", updatedAt: now }).where(eq(tasks.id, task.id));
          nextTaskStatus = "RUNNING";
        }
      } else {
        if (report.state === "RUNNING" && run.status === "RUNNING" && run.controlState === "PAUSE_REQUESTED") {
          const [openPause] = await tx
            .select({ id: agentRunCommands.id })
            .from(agentRunCommands)
            .where(
              and(
                eq(agentRunCommands.agentRunId, run.id),
                eq(agentRunCommands.kind, "PAUSE"),
                inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
              ),
            )
            .limit(1);
          if (!openPause) {
            patch.controlState = "RUNNING";
          }
        }
        if (report.totalPausedMs !== undefined && report.totalPausedMs > run.totalPausedMs) {
          patch.totalPausedMs = report.totalPausedMs;
        }
      }

      const [updatedRun] = await tx
        .update(agentRuns)
        .set(patch)
        .where(eq(agentRuns.id, run.id))
        .returning();

      return {
        task,
        updatedRun: updatedRun ?? run,
        appliedCommands,
        pausedNow,
        resumedNow,
        prevTaskStatus,
        nextTaskStatus,
        hasUsageReport: Boolean(report.usage),
      };
    });

    if (!committed) return;

    const { task, updatedRun, appliedCommands, pausedNow, resumedNow, prevTaskStatus, nextTaskStatus, hasUsageReport } =
      committed;

    if (pausedNow) {
      await this.deps.bus.emit(
        task.id,
        "AGENT_RUN_PAUSED",
        { agentRunId: updatedRun.id, opencodeSessionId: updatedRun.opencodeSessionId },
        task.projectId,
      );
    }
    if (resumedNow) {
      await this.deps.bus.emit(
        task.id,
        "AGENT_RUN_RESUMED",
        {
          agentRunId: updatedRun.id,
          totalPausedMs: updatedRun.totalPausedMs,
        },
        task.projectId,
      );
    }
    for (const cmd of appliedCommands) {
      if (cmd.kind === "STEER" || cmd.kind === "PAUSE_AND_STEER") {
        await this.deps.bus.emit(
          task.id,
          "AGENT_RUN_STEERED",
          {
            agentRunId: updatedRun.id,
            commandId: cmd.id,
            kind: cmd.kind,
            message: cmd.message,
          },
          task.projectId,
        );
      }
    }
    if (nextTaskStatus && nextTaskStatus !== prevTaskStatus) {
      await this.deps.bus.emit(
        task.id,
        "TASK_STATUS_CHANGED",
        {
          status: nextTaskStatus,
          from: prevTaskStatus,
          to: nextTaskStatus,
          stageId: task.stageId,
          stageKind: task.stageKind,
          stageVisit: task.stageVisit,
        },
        task.projectId,
      );
    }
    if (hasUsageReport) {
      this.deps.bus.usage(task.id, updatedRun.id, reconcileAgentRunUsage(updatedRun), task.projectId);
    }
  }

  async recordProxyUsage(runId: string, delta: ProxyUsageDelta): Promise<void> {
    if (!isUuid(runId)) return;
    if (
      delta.inputTokens === 0 &&
      delta.outputTokens === 0 &&
      delta.reasoningTokens === 0 &&
      delta.cacheReadTokens === 0 &&
      delta.cacheWriteTokens === 0
    ) {
      return;
    }

    const [updated] = await this.deps.db
      .update(agentRuns)
      .set({
        proxyInputTokens: sql`${agentRuns.proxyInputTokens} + ${delta.inputTokens}`,
        proxyOutputTokens: sql`${agentRuns.proxyOutputTokens} + ${delta.outputTokens}`,
        proxyReasoningTokens: sql`${agentRuns.proxyReasoningTokens} + ${delta.reasoningTokens}`,
        proxyCacheReadTokens: sql`${agentRuns.proxyCacheReadTokens} + ${delta.cacheReadTokens}`,
        proxyCacheWriteTokens: sql`${agentRuns.proxyCacheWriteTokens} + ${delta.cacheWriteTokens}`,
      })
      .where(eq(agentRuns.id, runId))
      .returning();

    if (!updated) return;
    const usage: TokenUsage = reconcileAgentRunUsage(updated);
    if (usage.costUsd !== updated.costUsd || usage.pricingTier !== updated.pricingTier) {
      await this.deps.db
        .update(agentRuns)
        .set({ costUsd: usage.costUsd, pricingTier: usage.pricingTier })
        .where(
          and(
            eq(agentRuns.id, runId),
            lte(agentRuns.proxyInputTokens, updated.proxyInputTokens),
            lte(agentRuns.proxyOutputTokens, updated.proxyOutputTokens),
          ),
        );
    }
    const projectId = this.activeRunSpecs.get(runId)?.projectId;
    this.deps.bus.usage(updated.taskId, updated.id, usage, projectId);
  }

  async stop(taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const stopped = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const stoppable = stopAvailability(task);
      if (!stoppable.allowed) throw new HttpError(409, stoppable.reason);

      const now = new Date();
      const [updated] = await tx
        .update(tasks)
        .set({ status: "FAILED", error: "Stopped by operator", updatedAt: now })
        .where(and(eq(tasks.id, taskId), inArray(tasks.status, ["RUNNING", "PAUSED"])))
        .returning();
      if (!updated) throw new HttpError(409, "Task is no longer RUNNING or PAUSED.");

      const cancelledPatch = { status: "CANCELLED" as const, completedAt: now, error: "Stopped by operator" };
      const [cancelledAgent, cancelledTest] = await Promise.all([
        tx
          .update(agentRuns)
          .set({
            ...cancelledPatch,
            controlState: "CANCEL_REQUESTED" as RunControlState,
            pausedAt: null,
          })
          .where(and(eq(agentRuns.taskId, taskId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .returning({
            id: agentRuns.id,
            stageId: agentRuns.stageId,
            executionRef: agentRuns.executionRef,
            sandboxId: agentRuns.sandboxId,
          }),
        tx
          .update(testRuns)
          .set(cancelledPatch)
          .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
          .returning({
            id: testRuns.id,
            stageId: testRuns.stageId,
            executionRef: testRuns.executionRef,
            sandboxId: testRuns.sandboxId,
          }),
      ]);

      if (cancelledAgent.length > 0) {
        await tx
          .update(agentRunCommands)
          .set({ status: "SUPERSEDED" })
          .where(
            and(
              inArray(
                agentRunCommands.agentRunId,
                cancelledAgent.map((r) => r.id),
              ),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          );
      }

      return { prev: task, updated, cancelledAgent, cancelledTest };
    });

    await this.cleanupCancelledRuns(taskId, stopped.cancelledAgent, stopped.cancelledTest);
    await this.preview.stopPreview(taskId, "Task stopped by operator").catch(() => undefined);
    await this.sandboxManager
      .stopSandboxForTask(taskId, "Stopped by operator", { saveHandoff: true })
      .catch(() => undefined);

    await this.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "FAILED",
        from: stopped.prev.status,
        to: "FAILED",
        stageId: stopped.prev.stageId,
        stageKind: stopped.prev.stageKind,
        stageVisit: stopped.prev.stageVisit,
      },
      stopped.prev.projectId,
    );
    await this.deps.bus.emit(
      taskId,
      "TASK_FAILED",
      {
        stageId: stopped.prev.stageId,
        stageKind: stopped.prev.stageKind,
        stageVisit: stopped.prev.stageVisit,
        error: "Stopped by operator",
      },
      stopped.prev.projectId,
    );

    return stopped.updated;
  }

  private stopExecutionTracked(taskId: string, execRef: string): Promise<void> {
    if (isControlPlaneTestRunRef(execRef)) return Promise.resolve();
    const existing = this.inFlightStops.get(execRef);
    if (existing) return existing.promise;
    const promise = this.deps.executionPlane
      .stop(execRef)
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlightStops.get(execRef)?.promise === promise) {
          this.inFlightStops.delete(execRef);
        }
      });
    this.inFlightStops.set(execRef, { taskId, promise });
    return promise;
  }

  async flushPendingStopsForTask(taskId: string): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [execRef, entry] of this.pendingStopTimers.entries()) {
      if (entry.taskId === taskId) {
        clearTimeout(entry.timer);
        this.pendingStopTimers.delete(execRef);
        promises.push(this.stopExecutionTracked(taskId, execRef));
      }
    }
    for (const entry of this.inFlightStops.values()) {
      if (entry.taskId === taskId) {
        promises.push(entry.promise);
      }
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  async flushAllPendingStops(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [execRef, entry] of this.pendingStopTimers.entries()) {
      clearTimeout(entry.timer);
      this.pendingStopTimers.delete(execRef);
      promises.push(this.stopExecutionTracked(entry.taskId, execRef));
    }
    for (const entry of this.inFlightStops.values()) {
      promises.push(entry.promise);
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  private async cleanupCancelledRuns(
    taskId: string,
    cancelledAgent: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
    cancelledTest: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
  ): Promise<void> {
    for (const r of cancelledAgent) {
      await this.flushLogBufferArtifact(taskId, r.stageId, r.id, true).catch(() => undefined);
      this.activeRunSpecs.delete(r.id);
      this.missingOrExitedSince.delete(r.id);
      if (r.sandboxId) {
        await this.sandboxManager
          .sendRunControl(r.sandboxId, { type: "RUN_CONTROL", runId: r.id, kind: "CANCEL", message: "Cancelled" })
          .catch(() => undefined);
        await this.sandboxManager.onRunCompleted(r.sandboxId, r.id).catch(() => undefined);
      } else if (r.executionRef && !isControlPlaneTestRunRef(r.executionRef)) {
        const pending = this.pendingStopTimers.get(r.executionRef);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStopTimers.delete(r.executionRef);
        }
        await this.deps.executionPlane.stop(r.executionRef).catch(() => undefined);
      }
    }
    for (const r of cancelledTest) {
      await this.flushLogBufferArtifact(taskId, r.stageId, r.id, false).catch(() => undefined);
      this.activeRunSpecs.delete(r.id);
      this.missingOrExitedSince.delete(r.id);
      if (r.sandboxId) {
        await this.sandboxManager
          .sendRunControl(r.sandboxId, { type: "RUN_CONTROL", runId: r.id, kind: "CANCEL", message: "Cancelled" })
          .catch(() => undefined);
        await this.sandboxManager.onRunCompleted(r.sandboxId, r.id).catch(() => undefined);
      } else if (r.executionRef && !isControlPlaneTestRunRef(r.executionRef)) {
        const pending = this.pendingStopTimers.get(r.executionRef);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingStopTimers.delete(r.executionRef);
        }
        await this.deps.executionPlane.stop(r.executionRef).catch(() => undefined);
      }
    }
  }

  private async cancelActiveRuns(taskId: string, reason: string): Promise<void> {
    const now = new Date();
    const cancelledPatch = { status: "CANCELLED" as const, completedAt: now, error: reason };

    const [cancelledAgent, cancelledTest] = await Promise.all([
      this.deps.db
        .update(agentRuns)
        .set({
          ...cancelledPatch,
          controlState: "CANCEL_REQUESTED" as RunControlState,
          pausedAt: null,
        })
        .where(and(eq(agentRuns.taskId, taskId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
        .returning({
          id: agentRuns.id,
          stageId: agentRuns.stageId,
          executionRef: agentRuns.executionRef,
          sandboxId: agentRuns.sandboxId,
        }),
      this.deps.db
        .update(testRuns)
        .set(cancelledPatch)
        .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
        .returning({
          id: testRuns.id,
          stageId: testRuns.stageId,
          executionRef: testRuns.executionRef,
          sandboxId: testRuns.sandboxId,
        }),
    ]);

    await this.cleanupCancelledRuns(taskId, cancelledAgent, cancelledTest);
  }

  async deleteTask(taskId: string, input: DeleteTaskInput): Promise<DeleteTaskResult> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);

    if (task.status === "RUNNING" || task.status === "PAUSED") {
      await this.stop(taskId).catch(() => undefined);
    }
    await this.cancelActiveRuns(taskId, "Task deleted");
    await this.flushPendingStopsForTask(taskId);
    await this.preview.stopPreview(taskId, "Task deleted").catch(() => undefined);
    await this.sandboxManager
      .stopSandboxForTask(taskId, "Task deleted", { saveHandoff: false, forceImmediateStop: true })
      .catch(() => undefined);

    let issuesClosed = 0;
    let pullRequestsClosed = 0;
    if (
      (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) ||
      (input.closeIssue && task.issueNumber)
    ) {
      const runtime = await this.deps.registry.forProject(task.projectId);
      const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
      if (token) {
        if (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) {
          await runtime.vcs
            .closePullRequest(
              { owner: runtime.project.owner, repo: runtime.project.repo, pullNumber: task.pullRequestNumber },
              token,
            )
            .then(() => {
              pullRequestsClosed += 1;
            })
            .catch(() => undefined);
        }
        if (input.closeIssue && task.issueNumber) {
          await runtime.vcs
            .closeIssue(
              { owner: runtime.project.owner, repo: runtime.project.repo, issueNumber: task.issueNumber },
              token,
            )
            .then(() => {
              issuesClosed += 1;
            })
            .catch(() => undefined);
        }
      }
    }

    await this.deps.bus.emit(taskId, "TASK_DELETED", { title: task.title }, task.projectId);
    await this.deps.db.delete(tasks).where(eq(tasks.id, taskId));
    await this.deps.artifacts.deletePrefix(`tasks/${taskId}/`).catch(() => undefined);
    this.dropTaskState(taskId);
    this.deps.bus.unbindTask(taskId);
    return { id: task.id, title: task.title, issuesClosed, pullRequestsClosed };
  }

  async answerQuestion(taskId: string, questionId: string, answer: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(questionId)) throw new HttpError(404, "Question not found");

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const now = new Date();
      const [prevTask] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!prevTask) throw new HttpError(404, "Task not found");

      const [existingQ] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.id, questionId), eq(questions.taskId, taskId)))
        .for("update")
        .limit(1);
      if (!existingQ) throw new HttpError(404, "Question not found");
      if (existingQ.status !== "PENDING") throw new HttpError(409, "Question already answered");

      if (
        prevTask.status !== "WAITING" ||
        prevTask.stageId !== existingQ.stageId ||
        prevTask.stageVisit !== existingQ.stageVisit
      ) {
        throw new HttpError(
          409,
          `Task is not WAITING on question stage ${existingQ.stageId} (currently ${prevTask.stageId} · ${prevTask.status}).`,
        );
      }

      const [answered] = await tx
        .update(questions)
        .set({ status: "ANSWERED", answer, answeredAt: now })
        .where(and(eq(questions.id, questionId), eq(questions.taskId, taskId), eq(questions.status, "PENDING")))
        .returning();
      if (!answered) throw new HttpError(409, "Question already answered");

      const [updatedTask] = await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: now })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.status, "WAITING"),
            eq(tasks.stageId, answered.stageId),
            eq(tasks.stageVisit, answered.stageVisit),
          ),
        )
        .returning();
      if (!updatedTask) throw new HttpError(409, "Task state changed concurrently.");

      return { prevTask, updatedTask };
    });

    this.deps.bus.bindTaskProject(taskId, claimed.prevTask.projectId);
    await this.deps.bus.emit(taskId, "QUESTION_ANSWERED", { questionId, answer }, claimed.prevTask.projectId);

    if (claimed.updatedTask) {
      const resumed = claimed.updatedTask;
      await this.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        {
          status: "RUNNING",
          from: claimed.prevTask.status,
          to: "RUNNING",
          stageId: resumed.stageId,
          stageKind: resumed.stageKind,
          stageVisit: resumed.stageVisit,
          agent: "PLANNER",
        },
        resumed.projectId,
      );
      await this.withTaskChain(taskId, () => this.dispatchStage(resumed));
    }
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async humanReviewAction(taskId: string, input: HumanReviewInput): Promise<TaskRow> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
      throw new HttpError(409, `Task is not WAITING in HUMAN_REVIEW (currently ${task.stageId} · ${task.status}).`);
    }
    const [approval] = await this.deps.db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.taskId, taskId),
          eq(approvals.stageId, task.stageId),
          eq(approvals.stageVisit, task.stageVisit),
          eq(approvals.status, "PENDING"),
        ),
      )
      .orderBy(desc(approvals.createdAt))
      .limit(1);

    if (!approval) {
      throw new HttpError(409, "No pending approval found for the current stage.");
    }
    return this.decideApproval(taskId, approval.id, input);
  }

  async decideApproval(taskId: string, approvalId: string, input: HumanReviewInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(approvalId)) throw new HttpError(404, "Approval not found");

    const preTask = await requireTask(taskId, this.deps.db, this.deps.bus);
    const runtime = await this.deps.registry.forProject(preTask.projectId);
    const feedback = input.decision === "REJECTED" ? input.feedback : null;

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const [approval] = await tx
        .select()
        .from(approvals)
        .where(and(eq(approvals.id, approvalId), eq(approvals.taskId, taskId)))
        .for("update")
        .limit(1);
      if (!approval) throw new HttpError(404, "Approval not found");
      if (approval.status !== "PENDING") throw new HttpError(409, "Approval already decided");

      if (
        task.status !== "WAITING" ||
        task.stageId !== approval.stageId ||
        task.stageVisit !== approval.stageVisit
      ) {
        throw new HttpError(
          409,
          `Task is no longer WAITING on approval stage ${approval.stageId} (currently ${task.stageId} · ${task.status}).`,
        );
      }

      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === task.stageId);
      if (!stage) throw new HttpError(409, `Current stage "${task.stageId}" missing from pipeline`);
      if (stage.kind !== "PLANNING" && stage.kind !== "HUMAN_REVIEW") {
        throw new HttpError(409, `Approvals cannot be decided in stage kind ${stage.kind}`);
      }

      let devStage: Extract<StageConfig, { kind: "DEVELOPMENT" }> | null = null;
      let combinedFeedback: string | null = feedback;
      if (stage.kind === "HUMAN_REVIEW" && input.decision === "REJECTED") {
        devStage = this.findPrecedingDevelopmentStage(config.pipeline, stage.id);
        if (!devStage) {
          throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to reject back to.");
        }
        const cycleReviews = await reviewsForLatestReviewCycle(taskId, tx);
        combinedFeedback = formatReviewRejectFeedback(feedback ?? "", cycleReviews);
      }

      const now = new Date();
      const [decided] = await tx
        .update(approvals)
        .set({ status: input.decision, feedback, decidedAt: now })
        .where(and(eq(approvals.id, approvalId), eq(approvals.status, "PENDING")))
        .returning();
      if (!decided) throw new HttpError(409, "Approval already decided");

      // Atomically claim task transition out of WAITING inside the same transaction.
      if (stage.kind === "PLANNING") {
        if (input.decision === "APPROVED") {
          const [runningTask] = await tx
            .update(tasks)
            .set({ status: "RUNNING", updatedAt: now })
            .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
            .returning();
          if (!runningTask) throw new HttpError(409, "Task state changed concurrently.");
          return { mode: "planning_approved" as const, prevTask: task, updatedTask: runningTask, stage, config };
        }
        const visit = await nextStageVisit(taskId, stage.id, tx);
        const [requeued] = await tx
          .update(tasks)
          .set({
            stageId: stage.id,
            stageKind: stage.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: feedback,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!requeued) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "planning_rejected" as const, prevTask: task, updatedTask: requeued, stage, config };
      }

      // HUMAN_REVIEW
      if (input.decision === "REJECTED") {
        const targetDev = devStage!;
        const visit = await nextStageVisit(taskId, targetDev.id, tx);
        const [requeued] = await tx
          .update(tasks)
          .set({
            stageId: targetDev.id,
            stageKind: targetDev.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: combinedFeedback,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!requeued) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "human_rejected" as const, prevTask: task, updatedTask: requeued, stage, config };
      }

      const [runningTask] = await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: now })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
        .returning();
      if (!runningTask) throw new HttpError(409, "Task state changed concurrently.");
      return { mode: "human_approved" as const, prevTask: task, updatedTask: runningTask, stage, config };
    });

    await this.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId, decision: input.decision, feedback },
      claimed.prevTask.projectId,
    );

    if (claimed.mode === "planning_approved") {
      await this.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        {
          status: "RUNNING",
          from: claimed.prevTask.status,
          to: "RUNNING",
          stageId: claimed.prevTask.stageId,
          stageKind: claimed.prevTask.stageKind,
          stageVisit: claimed.prevTask.stageVisit,
        },
        claimed.prevTask.projectId,
      );
      await this.withTaskChain(taskId, () =>
        this.advanceToNextStage(claimed.updatedTask, runtime, claimed.config),
      );
      return requireTask(taskId, this.deps.db, this.deps.bus);
    }

    if (claimed.mode === "planning_rejected" || claimed.mode === "human_rejected") {
      if (claimed.mode === "human_rejected") {
        await this.preview.stopPreview(taskId, "Changes requested in Human Review").catch(() => undefined);
      }
      await emitStageTransitionEvents(
        claimed.prevTask,
        {
          stageId: claimed.updatedTask.stageId,
          stageKind: claimed.updatedTask.stageKind as StageConfig["kind"],
          stageVisit: claimed.updatedTask.stageVisit,
          status: "RUNNING",
        },
        this.deps.bus,
      );
      await this.withTaskChain(taskId, () =>
        this.dispatchStage(claimed.updatedTask, runtime, claimed.config),
      );
      return requireTask(taskId, this.deps.db, this.deps.bus);
    }

    const humanStage = claimed.stage as Extract<StageConfig, { kind: "HUMAN_REVIEW" }>;
    await this.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "RUNNING",
        from: claimed.prevTask.status,
        to: "RUNNING",
        stageId: claimed.prevTask.stageId,
        stageKind: claimed.prevTask.stageKind,
        stageVisit: claimed.prevTask.stageVisit,
        merging: humanStage.allowMerge,
      },
      claimed.prevTask.projectId,
    );
    await this.withTaskChain(taskId, () =>
      this.completeApprovedHumanReview(claimed.updatedTask, runtime, claimed.config, humanStage),
    );
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  private async completeApprovedHumanReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "HUMAN_REVIEW" }>,
  ): Promise<void> {
    await this.preview.stopPreview(task.id, "Approved in Human Review").catch(() => undefined);
    let activeTask = await setStatus(task, "RUNNING", { merging: stage.allowMerge }, this.deps.db, this.deps.bus);

    if (stage.allowMerge && !activeTask.mergedCommitSha) {
      if (!activeTask.pullRequestNumber || !activeTask.branchName) {
        await failTask(
          activeTask.id,
          "Approved Task has no pull request to merge",
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        );
        return;
      }

      const token = this.requireGitHubToken(runtime);
      try {
        const changedFiles = await runtime.vcs
          .getPullRequestFiles(
            { owner: runtime.project.owner, repo: runtime.project.repo, pullNumber: activeTask.pullRequestNumber },
            token,
          )
          .catch(() => [] as string[]);

        const { sha } = await runtime.vcs.mergePr(
          {
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            pullNumber: activeTask.pullRequestNumber,
            commitTitle: activeTask.title,
            mergeMethod: "squash",
          },
          token,
        );

        await runtime.vcs
          .deleteBranch(
            { owner: runtime.project.owner, repo: runtime.project.repo, branch: activeTask.branchName },
            token,
          )
          .catch(() => undefined);

        const [mergedTask] = await this.deps.db
          .update(tasks)
          .set({ mergedCommitSha: sha, updatedAt: new Date() })
          .where(
            and(
              eq(tasks.id, activeTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, activeTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!mergedTask) return;
        activeTask = mergedTask;

        await this.deps.bus.emit(
          activeTask.id,
          "MERGED",
          { sha, pullRequestNumber: activeTask.pullRequestNumber, changedFiles },
          activeTask.projectId,
        );
      } catch (err) {
        await failTask(
          activeTask.id,
          `Failed to merge PR: ${errorMessage(err)}`,
          this.deps.db,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        );
        return;
      }
    }

    await this.advanceToNextStage(activeTask, runtime, config);
  }

  async decideReview(taskId: string, reviewId: string, input: DecideReviewInput): Promise<TaskRow> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const review = await this.requireReview(taskId, reviewId);
    const comment = input.comment.trim();
    if (input.decision === "REJECTED" && !comment) {
      throw new HttpError(400, "A comment is required when marking a review invalid.");
    }
    await this.deps.db
      .update(reviews)
      .set({ humanDecision: input.decision, humanComment: comment || null, humanDecidedAt: new Date() })
      .where(eq(reviews.id, review.id));
    await this.deps.bus.emit(
      taskId,
      input.decision === "ACCEPTED" ? "REVIEW_ACCEPTED" : "REVIEW_REJECTED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        decision: input.decision,
        comment: comment || null,
      },
      task.projectId,
    );
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async updateReview(taskId: string, reviewId: string, input: UpdateReviewInput): Promise<TaskRow> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const review = await this.requireReview(taskId, reviewId);
    const patch: Partial<typeof reviews.$inferInsert> = {};
    if (input.verdict !== undefined) patch.verdict = input.verdict as Verdict;
    if (input.findings !== undefined) patch.findings = input.findings as Finding[];
    if (!review.humanEdited) {
      patch.originalVerdict = review.verdict;
      patch.originalFindings = review.findings;
    }
    patch.humanEdited = true;
    await this.deps.db.update(reviews).set(patch).where(eq(reviews.id, review.id));
    await this.deps.bus.emit(
      taskId,
      "REVIEW_EDITED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        verdict: patch.verdict ?? review.verdict,
        findingCount: (patch.findings ?? review.findings).length,
      },
      task.projectId,
    );
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  async sendReviewBackToDeveloper(
    taskId: string,
    reviewId: string,
    input: SendReviewBackInput,
  ): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");

    const preTask = await requireTask(taskId, this.deps.db, this.deps.bus);
    const runtime = await this.deps.registry.forProject(preTask.projectId);

    const claimed = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update").limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const [review] = await tx
        .select()
        .from(reviews)
        .where(and(eq(reviews.id, reviewId), eq(reviews.taskId, taskId)))
        .limit(1);
      if (!review) throw new HttpError(404, "Review not found");

      if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
        throw new HttpError(409, "Send back is only available while the Task awaits your decision in HUMAN REVIEW.");
      }

      const [approval] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.taskId, taskId),
            eq(approvals.stageId, task.stageId),
            eq(approvals.stageVisit, task.stageVisit),
            eq(approvals.status, "PENDING"),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1);

      if (!approval) {
        throw new HttpError(409, "Send back needs a PENDING Approval.");
      }

      const cycleReviews = await reviewsForLatestReviewCycle(taskId, tx);
      const latestForReviewer = cycleReviews
        .filter((r) => r.reviewerId === review.reviewerId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!latestForReviewer || latestForReviewer.id !== review.id) {
        throw new HttpError(409, "That Review was superseded by a newer one.");
      }

      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const devStage = this.findPrecedingDevelopmentStage(config.pipeline, task.stageId);
      if (!devStage) {
        throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to send back to.");
      }

      let effective: ReviewRow = review;
      let reviewEdited = false;
      if (input.verdict !== undefined || input.findings !== undefined) {
        const patch: Partial<typeof reviews.$inferInsert> = { humanEdited: true };
        if (!review.humanEdited) {
          patch.originalVerdict = review.verdict;
          patch.originalFindings = review.findings;
        }
        if (input.verdict !== undefined) patch.verdict = input.verdict as Verdict;
        if (input.findings !== undefined) patch.findings = input.findings as Finding[];
        const [updated] = await tx.update(reviews).set(patch).where(eq(reviews.id, review.id)).returning();
        effective = updated!;
        reviewEdited = true;
      }

      const comment = input.comment.trim();
      const feedback = formatReviewRejectFeedback(comment, [effective]);
      const approvalFeedback = `[${effective.reviewerId}]${comment ? ` ${comment}` : " — sent back to Development."}`;
      const now = new Date();

      const [decided] = await tx
        .update(approvals)
        .set({ status: "REJECTED", feedback: approvalFeedback, decidedAt: now })
        .where(and(eq(approvals.id, approval.id), eq(approvals.status, "PENDING")))
        .returning();
      if (!decided) throw new HttpError(409, "Send back needs a PENDING Approval.");

      const visit = await nextStageVisit(taskId, devStage.id, tx);
      const [updatedTask] = await tx
        .update(tasks)
        .set({
          stageId: devStage.id,
          stageKind: devStage.kind,
          stageVisit: visit,
          status: "RUNNING",
          pendingFeedback: feedback,
          stageEnteredAt: now,
          error: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.status, "WAITING"),
            eq(tasks.stageId, task.stageId),
            eq(tasks.stageVisit, task.stageVisit),
          ),
        )
        .returning();
      if (!updatedTask) throw new HttpError(409, "Task state changed concurrently.");

      return {
        prevTask: task,
        updatedTask,
        effective,
        reviewEdited,
        approvalId: approval.id,
        approvalFeedback,
        config,
      };
    });

    if (claimed.reviewEdited) {
      await this.deps.bus.emit(
        taskId,
        "REVIEW_EDITED",
        {
          reviewId: claimed.effective.id,
          reviewerId: claimed.effective.reviewerId,
          verdict: claimed.effective.verdict,
          findingCount: claimed.effective.findings.length,
        },
        claimed.prevTask.projectId,
      );
    }

    await this.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId: claimed.approvalId, decision: "REJECTED", feedback: claimed.approvalFeedback },
      claimed.prevTask.projectId,
    );
    await this.deps.bus.emit(
      taskId,
      "REVIEW_SENT_BACK",
      { reviewId: claimed.effective.id, reviewerId: claimed.effective.reviewerId, approvalId: claimed.approvalId },
      claimed.prevTask.projectId,
    );
    await emitStageTransitionEvents(
      claimed.prevTask,
      {
        stageId: claimed.updatedTask.stageId,
        stageKind: "DEVELOPMENT",
        stageVisit: claimed.updatedTask.stageVisit,
        status: "RUNNING",
      },
      this.deps.bus,
    );
    await this.preview.stopPreview(taskId, "Review sent back to Development").catch(() => undefined);

    await this.withTaskChain(taskId, () =>
      this.dispatchStage(claimed.updatedTask, runtime, claimed.config),
    );
    return requireTask(taskId, this.deps.db, this.deps.bus);
  }

  private async requireReview(taskId: string, reviewId: string): Promise<ReviewRow> {
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");
    const [review] = await this.deps.db
      .select()
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.taskId, taskId)))
      .limit(1);
    if (!review) throw new HttpError(404, "Review not found");
    return review;
  }

  // ---- Reads --------------------------------------------------------------

  async listTasks(projectIdOrSlug?: string): Promise<BoardTask[]> {
    let resolvedProjectId: string | undefined;
    if (projectIdOrSlug) {
      const project = await requireProject(projectIdOrSlug, this.deps.db);
      resolvedProjectId = project.id;
    }

    const rows = resolvedProjectId
      ? await this.deps.db
          .select()
          .from(tasks)
          .where(eq(tasks.projectId, resolvedProjectId))
          .orderBy(desc(tasks.createdAt))
      : await this.deps.db.select().from(tasks).orderBy(desc(tasks.createdAt));

    if (rows.length === 0) return [];
    const taskIds = rows.map((t) => t.id);

    const [activeAgentRuns, activeTestRuns, pendingQuestions, pendingApprovals] = await Promise.all([
      this.deps.db
        .select()
        .from(agentRuns)
        .where(and(inArray(agentRuns.taskId, taskIds), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
        .orderBy(asc(agentRuns.createdAt)),
      this.deps.db
        .select()
        .from(testRuns)
        .where(and(inArray(testRuns.taskId, taskIds), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
        .orderBy(asc(testRuns.createdAt)),
      this.deps.db
        .select()
        .from(questions)
        .where(and(inArray(questions.taskId, taskIds), eq(questions.status, "PENDING"))),
      this.deps.db
        .select()
        .from(approvals)
        .where(and(inArray(approvals.taskId, taskIds), eq(approvals.status, "PENDING"))),
    ]);

    return rows.map((t) => {
      const activeAgent = activeAgentRuns.find((r) => r.taskId === t.id);
      const activeTest = activeTestRuns.find((r) => r.taskId === t.id);
      const pendingQ = pendingQuestions.find(
        (q) => q.taskId === t.id && q.stageId === t.stageId && q.stageVisit === t.stageVisit,
      );
      const pendingAp = pendingApprovals.find(
        (a) => a.taskId === t.id && a.stageId === t.stageId && a.stageVisit === t.stageVisit,
      );

      let activeRunKind: RunKind | null = null;
      let activeReviewerId: string | null = null;
      let activeComponentId: string | null = null;

      if (activeAgent) {
        activeRunKind = RunKindSchema.parse(activeAgent.agent);
        activeReviewerId = activeAgent.reviewerId;
        activeComponentId = activeAgent.componentId;
      } else if (activeTest) {
        activeRunKind =
          t.stageKind === "COMMAND_GATE"
            ? "COMMAND_GATE"
            : t.stageKind === "GITHUB_CHECKS"
              ? "GITHUB_CHECKS"
              : "VERIFY";
        activeComponentId = activeTest.componentId;
      }

      return {
        ...toTaskSummary(t),
        activeRunKind,
        activeReviewerId,
        activeComponentId,
        pendingQuestion: pendingQ ? toQuestionDto(pendingQ) : null,
        pendingApprovalId: pendingAp?.id ?? null,
      };
    });
  }

  async boardTask(taskId: string): Promise<BoardTask> {
    const taskRow = await requireTask(taskId, this.deps.db, this.deps.bus);
    const match = (await this.listTasks(taskRow.projectId)).find((t) => t.id === taskId);
    if (!match) throw new HttpError(404, "Task not found");
    return match;
  }

  async taskDetail(taskId: string): Promise<TaskDetail> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const [runs, commands, tests, qs, rvs, aps, deps, preview, arts, evs] = await Promise.all([
      this.deps.db.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)).orderBy(asc(agentRuns.createdAt)),
      this.deps.db
        .select()
        .from(agentRunCommands)
        .where(eq(agentRunCommands.taskId, taskId))
        .orderBy(asc(agentRunCommands.seq)),
      this.deps.db.select().from(testRuns).where(eq(testRuns.taskId, taskId)).orderBy(asc(testRuns.createdAt)),
      this.deps.db.select().from(questions).where(eq(questions.taskId, taskId)).orderBy(asc(questions.createdAt)),
      this.deps.db.select().from(reviews).where(eq(reviews.taskId, taskId)).orderBy(asc(reviews.createdAt)),
      this.deps.db.select().from(approvals).where(eq(approvals.taskId, taskId)).orderBy(asc(approvals.createdAt)),
      this.deps.db.select().from(deployments).where(eq(deployments.taskId, taskId)).orderBy(asc(deployments.createdAt)),
      this.preview.getLatestForTask(taskId),
      this.deps.db.select().from(artifacts).where(eq(artifacts.taskId, taskId)).orderBy(asc(artifacts.createdAt)),
      this.deps.db.select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.createdAt)),
    ]);

    return buildTaskDetailDto(task, {
      agentRuns: runs,
      runCommands: commands,
      testRuns: tests,
      questions: qs,
      reviews: rvs,
      approvals: aps,
      deployments: deps,
      preview,
      artifacts: arts,
      events: evs,
    });
  }

  // ---- Lifecycle / Recovery / Reconciler ----------------------------------

  async recover(): Promise<void> {
    const survivesRestart = this.deps.executionPlane.capabilities.survivesApiRestart;
    const interrupted = {
      status: "CANCELLED" as const,
      completedAt: new Date(),
      error: survivesRestart
        ? "API process restarted; worker no longer running"
        : "API process restarted",
    };

    if (!survivesRestart) {
      await this.deps.db
        .update(agentRuns)
        .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
        .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]));
      await this.deps.db
        .update(testRuns)
        .set(interrupted)
        .where(inArray(testRuns.status, ["QUEUED", "RUNNING"]));
    } else {
      await this.adoptOrCancelRunningRuns(interrupted);
    }

    const unpauseConditions = [
      eq(tasks.status, "PAUSED"),
      notInArray(tasks.stageKind, ["TODO", "DONE"]),
    ];
    if (this.adoptedTaskIds.size > 0) {
      unpauseConditions.push(notInArray(tasks.id, [...this.adoptedTaskIds]));
    }
    await this.deps.db
      .update(tasks)
      .set({ status: "RUNNING", updatedAt: new Date() })
      .where(and(...unpauseConditions));

    const open = await this.deps.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.status, "RUNNING"), notInArray(tasks.stageKind, ["TODO", "DONE"])));

    for (const t of open) {
      if (this.adoptedTaskIds.has(t.id)) continue;
      await this.withTaskChain(t.id, () => this.dispatchStage(t)).catch((err) => {
        console.error(`[workflow] recover(${t.id}) failed:`, err);
      });
    }
    this.adoptedTaskIds.clear();
  }

  /**
   * For execution planes whose workers outlive the API (Fargate), re-adopt runs
   * that are still RUNNING and cancel only the ones whose task is gone.
   */
  private async adoptOrCancelRunningRuns(interrupted: {
    status: "CANCELLED";
    completedAt: Date;
    error: string;
  }): Promise<void> {
    const [activeAgents, activeTests] = await Promise.all([
      this.deps.db
        .select()
        .from(agentRuns)
        .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
      this.deps.db
        .select()
        .from(testRuns)
        .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
    ]);

    const adoptedTaskIds = new Set<string>();

    for (const run of activeAgents) {
      const alive = run.executionRef
        ? (await this.deps.executionPlane.inspect(run.executionRef).catch(() => null))?.state === "RUNNING"
        : false;
      if (alive) {
        const spec = await this.getRunSpec(run.id).catch(() => null);
        if (spec) {
          adoptedTaskIds.add(run.taskId);
          continue;
        }
      }
      await this.deps.db
        .update(agentRuns)
        .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
        .where(eq(agentRuns.id, run.id));
    }

    for (const run of activeTests) {
      if (isControlPlaneTestRunRef(run.executionRef)) {
        adoptedTaskIds.add(run.taskId);
        continue;
      }
      const alive = run.executionRef
        ? (await this.deps.executionPlane.inspect(run.executionRef).catch(() => null))?.state === "RUNNING"
        : false;
      if (alive) {
        const spec = await this.getRunSpec(run.id).catch(() => null);
        if (spec) {
          adoptedTaskIds.add(run.taskId);
          continue;
        }
      }
      await this.deps.db.update(testRuns).set(interrupted).where(eq(testRuns.id, run.id));
    }

    this.adoptedTaskIds = adoptedTaskIds;
  }

  async pollDeployments(): Promise<void> {
    const rows = await this.deps.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.stageKind, "DEPLOY"), eq(tasks.status, "RUNNING")));

    for (const task of rows) {
      await this.withTaskChain(task.id, async () => {
        const fresh = await this.deps.db
          .select()
          .from(tasks)
          .where(eq(tasks.id, task.id))
          .limit(1)
          .then((r) => r[0]);
        if (!fresh || fresh.stageKind !== "DEPLOY" || fresh.status !== "RUNNING") return;
        const runtime = await this.deps.registry.forProject(fresh.projectId);
        const config = parseSnapshotConfig(fresh.configSnapshot) ?? runtime.config;
        await this.evaluateDeployStage(fresh, runtime, config);
      }).catch((err) => {
        console.error(`[workflow] pollDeployments(${task.id}) failed:`, err);
      });
    }
  }

  async pollGitHubChecks(): Promise<void> {
    const rows = await this.deps.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.stageKind, "GITHUB_CHECKS"), eq(tasks.status, "RUNNING")));

    for (const task of rows) {
      await this.withTaskChain(task.id, async () => {
        const fresh = await this.deps.db
          .select()
          .from(tasks)
          .where(eq(tasks.id, task.id))
          .limit(1)
          .then((r) => r[0]);
        if (!fresh || fresh.stageKind !== "GITHUB_CHECKS" || fresh.status !== "RUNNING") return;
        const runtime = await this.deps.registry.forProject(fresh.projectId);
        const config = parseSnapshotConfig(fresh.configSnapshot) ?? runtime.config;
        const stage = config.pipeline.find((s) => s.id === fresh.stageId);
        if (!stage || stage.kind !== "GITHUB_CHECKS") return;
        await this.evaluateGitHubChecksStage(fresh, runtime, config, stage);
      }).catch((err) => {
        console.error(`[workflow] pollGitHubChecks(${task.id}) failed:`, err);
      });
    }
  }

  async reconcileActiveRuns(): Promise<void> {
    const [liveAgents, liveTests] = await Promise.all([
      this.deps.db
        .select()
        .from(agentRuns)
        .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
      this.deps.db
        .select()
        .from(testRuns)
        .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
    ]);

    const activeRefs = [...liveAgents, ...liveTests];
    const activeIds = new Set(activeRefs.map((r) => r.id));
    for (const trackedId of this.missingOrExitedSince.keys()) {
      if (!activeIds.has(trackedId)) {
        this.missingOrExitedSince.delete(trackedId);
      }
    }

    const now = Date.now();
    const maxPausedMs = env.MAX_PAUSED_RUN_MIN * 60_000;
    const cancelledPauseRunIds = new Set<string>();

    for (const run of liveAgents) {
      const pausedSince = run.pausedAt ?? run.startedAt ?? run.createdAt;
      if (run.status === "PAUSED" && now - pausedSince.getTime() > maxPausedMs) {
        cancelledPauseRunIds.add(run.id);
        this.missingOrExitedSince.delete(run.id);
        await this.onWorkerComplete(run.id, {
          runId: run.id,
          status: "CANCELLED",
          exitCode: 1,
          error: `Paused run exceeded ${env.MAX_PAUSED_RUN_MIN}m idle limit`,
          opencodeSessionId: run.opencodeSessionId,
          durationMs: run.startedAt ? Math.max(0, now - run.startedAt.getTime()) : null,
          planner: null,
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        }).catch((err) => {
          console.error(`[workflow] reconcile paused-timeout onWorkerComplete(${run.id}) failed:`, err);
        });
        if (run.sandboxId) {
          await this.sandboxManager
            .sendRunControl(run.sandboxId, {
              type: "RUN_CONTROL",
              runId: run.id,
              kind: "CANCEL",
              message: `Paused run exceeded ${env.MAX_PAUSED_RUN_MIN}m idle limit`,
            })
            .catch(() => undefined);
          await this.sandboxManager.onRunCompleted(run.sandboxId, run.id).catch(() => undefined);
        } else if (run.executionRef) {
          const pending = this.pendingStopTimers.get(run.executionRef);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingStopTimers.delete(run.executionRef);
          }
          await this.stopExecutionTracked(run.taskId, run.executionRef);
        }
      }
    }

    for (const run of activeRefs) {
      if (isControlPlaneTestRunRef(run.executionRef)) {
        this.missingOrExitedSince.delete(run.id);
        continue;
      }
      if (cancelledPauseRunIds.has(run.id)) {
        continue;
      }
      if (this.inFlightLaunches.has(run.id)) {
        this.missingOrExitedSince.delete(run.id);
        continue;
      }

      if (!run.executionRef) {
        const startedMs = (run.startedAt ?? run.createdAt).getTime();
        if (now - startedMs < this.reconcileGraceMs) {
          continue;
        }
        const firstSeen = this.missingOrExitedSince.get(run.id);
        if (firstSeen === undefined) {
          this.missingOrExitedSince.set(run.id, now);
          continue;
        }
        if (now - firstSeen < this.reconcileGraceMs) {
          continue;
        }
        this.missingOrExitedSince.delete(run.id);
        await this.onWorkerComplete(run.id, {
          runId: run.id,
          status: "FAILED",
          exitCode: 1,
          error: "Worker run never received an execution reference",
          opencodeSessionId: null,
          durationMs: Math.max(0, now - startedMs),
          planner: null,
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        }).catch((err) => {
          console.error(`[workflow] reconcile missing-ref onWorkerComplete(${run.id}) failed:`, err);
        });
        continue;
      }

      let execStatus;
      try {
        execStatus = await this.deps.executionPlane.inspect(run.executionRef);
      } catch {
        continue;
      }

      if (execStatus.state === "RUNNING") {
        this.missingOrExitedSince.delete(run.id);
        continue;
      }

      const isNonZeroExit = execStatus.state === "EXITED" && execStatus.exitCode !== 0;
      const isMissing = execStatus.state === "MISSING";
      const isCleanExitWithoutCallback = execStatus.state === "EXITED" && execStatus.exitCode === 0;

      if (!isNonZeroExit && !isMissing && !isCleanExitWithoutCallback) continue;

      const firstSeen = this.missingOrExitedSince.get(run.id);
      if (firstSeen === undefined) {
        this.missingOrExitedSince.set(run.id, now);
        continue;
      }

      if (now - firstSeen < this.reconcileGraceMs) {
        continue;
      }

      this.missingOrExitedSince.delete(run.id);
      const reason =
        execStatus.error ??
        (execStatus.state === "MISSING"
          ? "Worker execution disappeared without completion callback"
          : `Worker container exited (code ${execStatus.exitCode ?? "unknown"}) without completion callback`);

      await this.onWorkerComplete(run.id, {
        runId: run.id,
        status: "FAILED",
        exitCode: execStatus.exitCode ?? 1,
        error: reason,
        opencodeSessionId: null,
        durationMs: run.startedAt ? Math.max(0, now - run.startedAt.getTime()) : null,
        planner: null,
        review: null,
        testSummary: null,
        commandResults: [],
        commitSha: null,
        changedFiles: [],
        artifacts: [],
        usage: null,
      }).catch((err) => {
        console.error(`[workflow] reconcile onWorkerComplete(${run.id}) failed:`, err);
      });
      if (!run.sandboxId) {
        await this.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
      } else {
        await this.sandboxManager.onRunCompleted(run.sandboxId, run.id).catch(() => undefined);
      }
    }
  }

  async reconcileSandboxes(): Promise<void> {
    await this.sandboxManager.reconcileSandboxes();
  }
}

function orConditions(conditions: ReturnType<typeof eq>[]) {
  return conditions.length === 1 ? conditions[0]! : sql`(${sql.join(conditions, sql` OR `)})`;
}

function formatReviewRejectFeedback(header: string, reviewRows: readonly ReviewRow[]): string {
  const findingsText = reviewRows
    .flatMap((r) =>
      r.findings.map(
        (f) =>
          `- [${r.reviewerId}] ${f.severity}: ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`,
      ),
    )
    .join("\n");
  return `${header || "Reviewer requested changes"}\n\nReviewer findings:\n${findingsText || "- (none)"}`;
}

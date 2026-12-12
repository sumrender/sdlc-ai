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
  type ChatDeliveryMode,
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
  type WorkerChatBatch,
  type WorkerCommandResult,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
  type WorkerStateReport,
} from "@sdlc-ai/shared";
import {
  agentChatItems,
  agentRunCommands,
  agentRuns,
  approvals,
  artifacts,
  deployments,
  events,
  organizations,
  projects,
  questions,
  reviews,
  taskPreviews,
  taskSandboxes,
  tasks,
  testRuns,
  type AgentChatItemRow,
  type AgentRunCommandRow,
  type AgentRunRow,
  type ApprovalRow,
  type QuestionRow,
  type ReviewRow,
  type ProjectRow,
  type TaskRow,
  type TestRunRow,
} from "../db/schema.js";
import { loadProjectRepos, syncProjectPrimaryRepo, toRepoSnapshot } from "../db/repos.js";
import type { DbExecutor, DbTx } from "../db/tenant.js";
import { TenantArtifactStore } from "../artifacts/store.js";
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
import { EphemeralE2EService } from "../e2e/service.js";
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
  parseRepoSnapshot,
  parseSnapshotConfig,
  reconcileAgentRunUsage,
  requireProject,
  requireTask,
  reviewsForLatestReviewCycle,
  setStatus,
  syncTaskReposAfter,
  tail,
  toAgentChatItemDto,
  toAgentRunCommandDto,
  toQuestionDto,
  toTaskSummary,
  transitionStageInTx,
  updateTask,
} from "./tasks.js";

const GLOBAL_START_LOCK_KEY = 424_242;
const MAX_BUFFERED_LOG_BYTES = 2 * 1024 * 1024;
/**
 * A Task that sat RUNNING this long with no active run, pending approval/question or in-flight
 * deployment has nothing left to drive it. Deliberately far above any gap between two pipeline steps.
 */
const DEFAULT_STALLED_TASK_THRESHOLD_MS = 20 * 60_000;
/** Tasks in terminal board states older than this many rows are left out of the board list. */
const MAX_BOARD_TERMINAL_TASKS = 200;
/** Keeps `IN (...)` lists far below PostgreSQL's 65,535 bind-parameter limit. */
const IN_ARRAY_CHUNK_SIZE = 1_000;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Stage kinds whose RUNNING / PAUSED Tasks hold an execution slot (see `activeTasksCondition`). */
function stageKindHoldsSlot(stageKind: string): boolean {
  return stageKind !== "TODO" && stageKind !== "DONE" && stageKind !== "DEPLOY";
}

function taskHoldsSlot(task: Pick<TaskRow, "stageKind" | "status">): boolean {
  return stageKindHoldsSlot(task.stageKind) && (task.status === "RUNNING" || task.status === "PAUSED");
}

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
  /** How long a RUNNING Task may have nothing driving it before the reconciler fails it as stalled. */
  stalledTaskThresholdMs?: number;
}

export class WorkflowService {
  readonly deps: Deps;
  readonly sandboxManager: TaskSandboxManager;
  readonly preview: PreviewService;
  readonly e2e: EphemeralE2EService;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly activeRunSpecs = new Map<string, RunSpec>();
  private readonly runOrgIds = new Map<string, string>();
  private readonly logBuffers = new Map<string, { chunks: string[]; bytes: number }>();
  private readonly missingOrExitedSince = new Map<string, number>();
  private adoptedTaskIds = new Set<string>();
  private readonly inFlightLaunches = new Set<string>();
  private readonly pendingStopTimers = new Map<string, { taskId: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly inFlightStops = new Map<string, { taskId: string; promise: Promise<void> }>();
  private readonly reconcileGraceMs: number;
  private readonly maxGlobalConcurrentTasks: number;
  private readonly controlPlanePublicUrl: string;
  private readonly stalledTaskThresholdMs: number;
  private lastStalledSweepAt = 0;

  constructor(deps: Deps, options: WorkflowServiceOptions = {}) {
    this.deps = deps;
    this.reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? TIMEOUTS.RECONCILE_GRACE_MS;
    this.maxGlobalConcurrentTasks = options.maxGlobalConcurrentTasks ?? env.MAX_GLOBAL_CONCURRENT_TASKS;
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? env.CONTROL_PLANE_URL).replace(/\/+$/, "");
    this.stalledTaskThresholdMs = options.stalledTaskThresholdMs ?? DEFAULT_STALLED_TASK_THRESHOLD_MS;
    this.sandboxManager = new TaskSandboxManager(
      {
        dbScope: deps.dbScope,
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
    this.e2e = new EphemeralE2EService(deps, {
      controlPlanePublicUrl: this.controlPlanePublicUrl,
      reconcileGraceMs: this.reconcileGraceMs,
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
        this.runOrgIds.delete(runId);
        this.logBuffers.delete(runId);
        this.missingOrExitedSince.delete(runId);
      }
    }
  }

  private async resolveOrgIdForProject(projectId: string): Promise<string | null> {
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1),
    );
    return row?.orgId ?? null;
  }

  // ---- Internal Router Callbacks ------------------------------------------

  async getRunSpec(runId: string): Promise<RunSpec | null> {
    const cached = this.activeRunSpecs.get(runId);
    if (cached) return cached;
    if (!isUuid(runId)) return null;

    const [agentRun] = await this.deps.dbScope.system().query((tx) =>
      tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1),
    );

    if (agentRun) {
      const orgId = agentRun.orgId;
      const task = await this.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, orgId), eq(tasks.id, agentRun.taskId)))
            .limit(1)
            .then((r) => r[0]),
        );
      if (!task) return null;
      const runtime = await this.deps.registry.forProject(orgId, task.projectId);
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
      this.runOrgIds.set(runId, orgId);
      if (isActiveRun(agentRun.status)) {
        this.activeRunSpecs.set(runId, spec);
      }
      return spec;
    }

    const [testRun] = await this.deps.dbScope.system().query((tx) =>
      tx.select().from(testRuns).where(eq(testRuns.id, runId)).limit(1),
    );
    if (!testRun) return null;

    const orgId = testRun.orgId;
    const task = await this.deps.dbScope
      .forOrg(orgId)
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, testRun.taskId)))
          .limit(1)
          .then((r) => r[0]),
      );
    if (!task) return null;
    const runtime = await this.deps.registry.forProject(orgId, task.projectId);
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
    this.runOrgIds.set(runId, orgId);
    if (isActiveRun(testRun.status)) {
      this.activeRunSpecs.set(runId, spec);
    }
    return spec;
  }

  async getSecretsForRun(orgId: string, projectId: string, _runId: string): Promise<readonly string[]> {
    const runtime = await this.deps.registry.forProject(orgId, projectId);
    return Object.values(runtime.secrets);
  }

  async onWorkerLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    const spec = await this.getRunSpec(runId);
    if (!spec) return;
    const orgId = this.runOrgIds.get(runId) ?? (await this.resolveOrgIdForProject(spec.projectId));
    if (!orgId) return;
    const isTestRun = spec.runKind === "VERIFY" || spec.runKind === "COMMAND_GATE";
    const ref = isTestRun ? { testRunId: runId } : { agentRunId: runId };

    const runtime = await this.deps.registry.forProject(orgId, spec.projectId).catch(() => null);
    const secretValues = runtime ? Object.values(runtime.secrets) : [];
    const shouldBuffer = this.activeRunSpecs.has(runId);

    let buf = shouldBuffer ? this.logBuffers.get(runId) : undefined;
    if (shouldBuffer && !buf) {
      buf = { chunks: [], bytes: 0 };
      this.logBuffers.set(runId, buf);
    }

    for (const entry of batch.entries) {
      const safeLine = redactSecrets(entry.line, secretValues);
      this.deps.bus.output(spec.taskId, ref, safeLine, { orgId, projectId: spec.projectId });
      if (buf) {
        const formatted = `${entry.at} [${entry.stream}] ${safeLine}\n`;
        if (buf.bytes + formatted.length <= MAX_BUFFERED_LOG_BYTES) {
          buf.chunks.push(formatted);
          buf.bytes += formatted.length;
        }
      }
    }
  }

  async onWorkerChat(runId: string, batch: WorkerChatBatch): Promise<void> {
    if (!isUuid(runId) || batch.events.length === 0) return;
    const spec = await this.getRunSpec(runId);
    if (!spec) return;
    const orgId = this.runOrgIds.get(runId) ?? (await this.resolveOrgIdForProject(spec.projectId));
    if (!orgId) return;

    const runtime = await this.deps.registry.forProject(orgId, spec.projectId).catch(() => null);
    const secretValues = runtime ? Object.values(runtime.secrets) : [];
    const redactVal = (val: unknown): unknown => {
      if (typeof val === "string") return redactSecrets(val, secretValues);
      if (Array.isArray(val)) return val.map(redactVal);
      if (val !== null && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = redactVal(v);
        }
        return out;
      }
      return val;
    };
    const capText = (s: string, maxChars: number): string =>
      s.length <= maxChars ? s : `${s.slice(0, maxChars)}\n… [truncated]`;

    const persistedRows: AgentChatItemRow[] = [];
    await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, spec.taskId);
      for (const ev of batch.events) {
        const safeText = capText(redactSecrets(ev.text, secretValues), 64_000);
        const safeOutput =
          ev.toolOutput !== undefined && ev.toolOutput !== null
            ? capText(redactSecrets(ev.toolOutput, secretValues), 64_000)
            : null;
        const safeInput =
          ev.toolInput !== undefined && ev.toolInput !== null
            ? (redactVal(ev.toolInput) as Record<string, unknown>)
            : null;
        const now = new Date();
        const createdAt = Number.isFinite(Date.parse(ev.at)) ? new Date(ev.at) : now;
        const itemKey = ev.itemKey ?? null;

        if (itemKey) {
          const [row] = await tx
            .insert(agentChatItems)
            .values({
              orgId,
              taskId: spec.taskId,
              agentRunId: runId,
              seq: ev.seq,
              itemKey,
              kind: ev.kind,
              role: ev.role,
              text: safeText,
              toolName: ev.toolName ?? null,
              toolStatus: ev.toolStatus ?? null,
              toolInput: safeInput,
              toolOutput: safeOutput,
              durationMs: ev.durationMs ?? null,
              delivery: ev.delivery ?? null,
              skillName: ev.skillName ?? null,
              createdAt,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [agentChatItems.agentRunId, agentChatItems.itemKey],
              targetWhere: sql`${agentChatItems.itemKey} is not null`,
              set: {
                seq: ev.seq,
                kind: ev.kind,
                text: safeText,
                ...(ev.toolName !== undefined ? { toolName: ev.toolName } : {}),
                ...(ev.toolStatus !== undefined ? { toolStatus: ev.toolStatus } : {}),
                ...(ev.toolInput !== undefined ? { toolInput: safeInput } : {}),
                ...(ev.toolOutput !== undefined ? { toolOutput: safeOutput } : {}),
                ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
                updatedAt: now,
              },
            })
            .returning();
          if (row) persistedRows.push(row);
        } else {
          const [row] = await tx
            .insert(agentChatItems)
            .values({
              orgId,
              taskId: spec.taskId,
              agentRunId: runId,
              seq: ev.seq,
              itemKey: null,
              kind: ev.kind,
              role: ev.role,
              text: safeText,
              toolName: ev.toolName ?? null,
              toolStatus: ev.toolStatus ?? null,
              toolInput: safeInput,
              toolOutput: safeOutput,
              durationMs: ev.durationMs ?? null,
              delivery: ev.delivery ?? null,
              skillName: ev.skillName ?? null,
              createdAt,
              updatedAt: now,
            })
            .returning();
          if (row) persistedRows.push(row);
        }
      }
    });

    const scope = { orgId, projectId: spec.projectId };
    for (const row of persistedRows) {
      const dto = toAgentChatItemDto(row);
      const isLarge = Boolean((dto.toolOutput && dto.toolOutput.length > 2000) || dto.text.length > 4000);
      this.deps.bus.chat(spec.taskId, dto, scope, isLarge);
    }
  }

  async recordArtifact(input: RecordArtifactInput): Promise<void> {
    const resolved = await this.deps.dbScope.system().query(async (tx) => {
      const [agentRun] = await tx
        .select({ id: agentRuns.id, orgId: agentRuns.orgId })
        .from(agentRuns)
        .where(eq(agentRuns.id, input.runId))
        .limit(1);
      if (agentRun) {
        return { orgId: agentRun.orgId, isAgent: true };
      }
      const [testRun] = await tx
        .select({ orgId: testRuns.orgId })
        .from(testRuns)
        .where(eq(testRuns.id, input.runId))
        .limit(1);
      if (testRun) {
        return { orgId: testRun.orgId, isAgent: false };
      }
      const [task] = await tx
        .select({ orgId: tasks.orgId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      return task ? { orgId: task.orgId, isAgent: false } : null;
    });
    if (!resolved) return;

    const agentRunId = resolved.isAgent ? input.runId : null;
    const testRunId = resolved.isAgent ? null : input.runId;

    await this.deps.dbScope.forOrg(resolved.orgId).query((tx) =>
      tx.insert(artifacts).values({
        orgId: resolved.orgId,
        taskId: input.taskId,
        stageId: input.stageId,
        agentRunId,
        testRunId,
        type: input.type,
        name: input.name,
        storageKey: input.storageKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
      }),
    );
  }

  async onWorkerComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(runId)) return;

    // 1. Determine whether this runId belongs to agentRuns or testRuns and claim atomically.
    const claimed = await this.deps.dbScope.system().transaction(async (tx) => {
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
                orgId: agentClaimed.orgId,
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
    this.runOrgIds.delete(runId);

    if (!claimed) {
      // Run was already settled (duplicate callback, reconciler, or CANCELLED by stop).
      // Flush any buffered logs safely if present, without modifying run status or advancing the task.
      if (this.logBuffers.has(runId)) {
        const cancelled = await this.deps.dbScope.system().query(async (tx) => {
          const [cancelledAgent] = await tx
            .select({ orgId: agentRuns.orgId, taskId: agentRuns.taskId, stageId: agentRuns.stageId })
            .from(agentRuns)
            .where(eq(agentRuns.id, runId))
            .limit(1);
          if (cancelledAgent) return { ...cancelledAgent, isAgent: true };
          const [cancelledTest] = await tx
            .select({ orgId: testRuns.orgId, taskId: testRuns.taskId, stageId: testRuns.stageId })
            .from(testRuns)
            .where(eq(testRuns.id, runId))
            .limit(1);
          return cancelledTest ? { ...cancelledTest, isAgent: false } : null;
        });
        if (cancelled) {
          await this.flushLogBufferArtifact(
            cancelled.orgId,
            cancelled.taskId,
            cancelled.stageId,
            runId,
            cancelled.isAgent,
          ).catch(() => undefined);
        } else {
          this.logBuffers.delete(runId);
        }
      }
      return;
    }

    const orgId = claimed.row.orgId;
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
      orgId,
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
        this.deps.bus.usage(
          taskId,
          runId,
          reconciled,
          specProjectId ? { orgId, projectId: specProjectId } : { orgId },
        );
      }
    }

    await this.withTaskChain(taskId, async () => {
      const task = await this.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
            .limit(1)
            .then((r) => r[0]),
        );
      if (!task || task.status === "FAILED" || task.status === "COMPLETED") {
        return;
      }
      if (task.stageId !== claimed.row.stageId || task.stageVisit !== claimed.row.stageVisit) {
        return;
      }

      // The run is already claimed as settled, so nothing will call back for it again: any throw from
      // here on must fail the Task, or it would sit RUNNING with nothing driving it.
      try {
        const runtime = await this.deps.registry.forProject(orgId, task.projectId);
        const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
        const stage = config.pipeline.find((s) => s.id === task.stageId);
        if (!stage) {
          await this.deps.dbScope.forOrg(orgId).query((tx) =>
            failTask(
              task.id,
              `Stage "${task.stageId}" missing from configSnapshot`,
              tx,
              this.deps.bus,
              { stageId: task.stageId, stageVisit: task.stageVisit },
            ),
          );
          return;
        }

        if (claimed.kind === "agent") {
          await this.handleAgentRunCompleted(task, runtime, config, stage, claimed.row, payload, claimed.createdReview);
        } else {
          await this.handleTestRunCompleted(task, runtime, config, stage, claimed.row, payload);
        }
      } catch (err) {
        console.error(`[workflow] handling completed run ${runId} for task ${task.id} failed:`, err);
        await this.deps.dbScope.forOrg(orgId).query((tx) =>
          failTask(
            task.id,
            `Failed to process the result of the ${claimed.kind === "agent" ? claimed.row.agent : "test"} run: ${errorMessage(err)}. Retry to run the stage again.`,
            tx,
            this.deps.bus,
            { stageId: task.stageId, stageVisit: task.stageVisit },
          ),
        );
      }
    });
  }

  private async flushLogBufferArtifact(
    orgId: string,
    taskId: string,
    stageId: string,
    runId: string,
    isAgent: boolean,
  ): Promise<void> {
    const buf = this.logBuffers.get(runId);
    this.logBuffers.delete(runId);
    if (!buf || buf.chunks.length === 0) return;

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const existing = await orgDb.query((tx) =>
      tx
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.taskId, taskId),
            eq(artifacts.type, "LOG"),
            isAgent ? eq(artifacts.agentRunId, runId) : eq(artifacts.testRunId, runId),
          ),
        )
        .limit(1),
    );
    if (existing.length > 0) return;

    const key = `tasks/${taskId}/runs/${runId}/run.log`;
    const stored = await TenantArtifactStore.forOrg(this.deps.artifacts, orgId).put(
      key,
      buf.chunks.join(""),
      "text/plain; charset=utf-8",
    );
    await orgDb.query((tx) =>
      tx.insert(artifacts).values({
        orgId,
        taskId,
        stageId,
        agentRunId: isAgent ? runId : null,
        testRunId: isAgent ? null : runId,
        type: "LOG",
        name: "run.log",
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      }),
    );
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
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
        scope,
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
          scope,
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
        scope,
      );
      await orgDb.query((tx) =>
        failTask(
          task.id,
          payload.error ?? `${runKind} ${payload.status}`,
          tx,
          this.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        ),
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
      scope,
    );

    if (runKind === "PLANNER" && stage.kind === "PLANNING") {
      const planner = payload.planner;
      if (planner?.question && planner.question.text.trim().length > 0) {
        const q = await orgDb.query(async (tx) => {
          const [insertedQ] = await tx
            .insert(questions)
            .values({
              orgId,
              taskId: task.id,
              stageId: stage.id,
              stageVisit: task.stageVisit,
              agentRunId: run.id,
              text: planner.question!.text.trim(),
              options: planner.question!.options ?? null,
              status: "PENDING",
            })
            .returning();
          return insertedQ!;
        });
        await this.deps.bus.emit(
          task.id,
          "QUESTION_CREATED",
          { question: toQuestionDto(q) },
          scope,
        );
        await orgDb.query((tx) => setStatus(task, "WAITING", { agent: "PLANNER" }, tx, this.deps.bus));
        return;
      }

      if (planner?.plan && planner.plan.trim().length > 0) {
        const planResult = await orgDb.query(async (tx) => {
          const [updatedTask] = await tx
            .update(tasks)
            .set({ plan: planner.plan!.trim(), pendingFeedback: null, updatedAt: new Date() })
            .where(
              and(
                eq(tasks.orgId, orgId),
                eq(tasks.id, task.id),
                eq(tasks.stageId, task.stageId),
                eq(tasks.stageVisit, task.stageVisit),
                notInArray(tasks.status, ["FAILED", "COMPLETED"]),
              ),
            )
            .returning();
          if (!updatedTask) return null;
          if (!stage.requireApproval) return { updatedTask, approval: null };
          const [ap] = await tx
            .insert(approvals)
            .values({
              orgId,
              taskId: task.id,
              stageId: stage.id,
              stageVisit: task.stageVisit,
              status: "PENDING",
            })
            .returning();
          return { updatedTask, approval: ap! };
        });
        if (!planResult) return;

        if (planResult.approval) {
          await this.deps.bus.emit(
            task.id,
            "APPROVAL_REQUESTED",
            { approvalId: planResult.approval.id, stageId: stage.id, stageVisit: task.stageVisit },
            scope,
          );
          await orgDb.query((tx) =>
            setStatus(planResult.updatedTask, "WAITING", { approvalId: planResult.approval!.id }, tx, this.deps.bus),
          );
          return;
        }
        await this.advanceToNextStage(planResult.updatedTask, runtime, config);
        return;
      }

      await orgDb.query((tx) =>
        failTask(
          task.id,
          "Planner completed without returning a plan or clarifying question",
          tx,
          this.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        ),
      );
      return;
    }

    if (runKind === "DEVELOPER" && stage.kind === "DEVELOPMENT") {
      const branchName = task.branchName;
      if (!branchName) {
        await orgDb.query((tx) =>
          failTask(
            task.id,
            "Developer completed without branchName",
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: task.stageVisit },
          ),
        );
        return;
      }

      // The DEVELOPER run is already claimed COMPLETED: a token or PR failure must fail the Task
      // (retryable) instead of leaving it RUNNING with no run.
      let prRef: Awaited<ReturnType<ProjectRuntime["vcs"]["createOrUpdatePr"]>>;
      try {
        const token = await this.requireVcsToken(runtime);
        const prBody = renderPrDescription({
          task,
          plan: task.plan,
          changedFiles: payload.changedFiles,
          commandResults: payload.commandResults,
          controlPlaneUrl: this.controlPlanePublicUrl,
        });
        const taskRepo = this.repoForTask(task, runtime);
        prRef = await runtime.vcs.createOrUpdatePr(
          {
            owner: taskRepo.owner,
            repo: taskRepo.repo,
            head: branchName,
            base: taskRepo.defaultBranch,
            title: task.title,
            body: prBody,
          },
          token,
        );
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            task.id,
            `Development finished but the pull request could not be opened: ${errorMessage(err)}`,
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: task.stageVisit },
          ),
        );
        return;
      }

      // Re-verify task was not stopped/failed while VCS call was in flight
      const [updatedTask] = await orgDb.query((tx) =>
        syncTaskReposAfter(
          tx,
          tx
            .update(tasks)
            .set({
              pullRequestNumber: prRef.number,
              pullRequestUrl: prRef.url,
              pendingFeedback: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(tasks.orgId, orgId),
                eq(tasks.id, task.id),
                eq(tasks.stageId, task.stageId),
                eq(tasks.stageVisit, task.stageVisit),
                notInArray(tasks.status, ["FAILED", "COMPLETED"]),
              ),
            )
            .returning(),
        ),
      );
      if (!updatedTask) return;

      if (prRef.created) {
        await this.deps.bus.emit(
          task.id,
          "PR_CREATED",
          { number: prRef.number, url: prRef.url, branch: branchName },
          scope,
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
        scope,
      );
      const runningTask = await orgDb.query(async (tx) => {
        const freshTask = await getTask(orgId, task.id, tx, this.deps.bus);
        if (
          !freshTask ||
          (freshTask.status !== "RUNNING" && freshTask.status !== "PAUSED") ||
          freshTask.stageId !== stage.id ||
          freshTask.stageVisit !== task.stageVisit
        ) {
          return null;
        }
        return freshTask.status === "PAUSED"
          ? setStatus(freshTask, "RUNNING", {}, tx, this.deps.bus)
          : freshTask;
      });
      if (!runningTask) return;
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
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
        scope,
      );

      if (task.pullRequestNumber) {
        const runArtifacts = await orgDb.query((tx) =>
          tx
            .select()
            .from(artifacts)
            .where(eq(artifacts.testRunId, run.id))
            .orderBy(asc(artifacts.createdAt)),
        );

        const commentBody = renderVerificationComment({
          stageName: stage.name,
          componentId: stage.componentId,
          testRun: run,
          commandResults: payload.commandResults,
          artifacts: runArtifacts,
          controlPlaneUrl: this.controlPlanePublicUrl,
        });

        const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
        if (token) {
          const posted = await runtime.vcs
            .commentOnPr(
              {
                owner: runtime.primaryRepo.owner,
                repo: runtime.primaryRepo.repo,
                pullNumber: task.pullRequestNumber,
                body: commentBody,
              },
              token,
            )
            .catch(() => null);
          if (posted) {
            await this.deps.bus.emit(
              task.id,
              "PR_COMMENT_POSTED",
              { url: posted.url, testRunId: run.id },
              scope,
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
        scope,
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

    const orgId = task.orgId;
    const scope = { orgId, projectId: task.projectId };
    const outcome: SettlementOutcome = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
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
        scope,
      );
      return;
    }

    if (outcome.kind === "failed") {
      await this.emitTaskFailedEvents(outcome.fromTask, outcome.error);
      return;
    }

    const runtime = await this.deps.registry.forProject(orgId, outcome.updatedTask.projectId);

    if (outcome.kind === "completed") {
      await this.deps.bus.emit(
        outcome.fromTask.id,
        "STAGE_COMPLETED",
        outcome.stageCompletedPayload,
        scope,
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
          scope,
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
      scope,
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
    const scope = { orgId: fromTask.orgId, projectId: fromTask.projectId };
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
      scope,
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
      scope,
    );
  }

  private async handleRejectToDevOrFail(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" | "COMMAND_GATE" | "GITHUB_CHECKS" }>,
    feedback: string,
  ): Promise<void> {
    const scope = { orgId: task.orgId, projectId: task.projectId };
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
              scope,
            );
          },
        });
        if (transitioned) return;
      }
    }

    await this.deps.dbScope.forOrg(task.orgId).query((tx) =>
      failTask(task.id, feedback, tx, this.deps.bus, {
        stageId: stage.id,
        stageVisit: task.stageVisit,
      }),
    );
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const idx = config.pipeline.findIndex((s) => s.id === task.stageId);
    if (idx === -1) {
      await orgDb.query((tx) =>
        failTask(task.id, `Stage "${task.stageId}" not found in pipeline`, tx, this.deps.bus, {
          stageId: task.stageId,
          stageVisit: task.stageVisit,
        }),
      );
      return;
    }

    if (idx + 1 >= config.pipeline.length) {
      const claimed = await orgDb.transaction(async (tx) => {
        await acquireTaskLock(tx, task.id);
        const [fresh] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
          .for("update")
          .limit(1);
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
        scope,
      );
      const hasMainPreview = await orgDb.query((tx) =>
        tx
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
          .then((rows) => rows.length > 0),
      );
      if (!hasMainPreview) {
        await this.sandboxManager.stopSandboxForTask(orgId, task.id, "Task completed", { saveHandoff: false }).catch(() => undefined);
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
      /** Operator-initiated jumps out of a non-counted state must pass the concurrency caps. */
      enforceCapacity?: boolean;
      beforeDispatch?: () => Promise<void>;
    },
  ): Promise<boolean> {
    const orgId = task.orgId;
    const runClaim = <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> =>
      options?.enforceCapacity ? this.capacityTransaction(fn) : this.deps.dbScope.forOrg(orgId).transaction(fn);
    const claimed = await runClaim(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
      if (!fresh) return null;
      if (fresh.stageId !== task.stageId || fresh.stageVisit !== task.stageVisit) return null;
      if (!options?.allowFromFailed && (fresh.status === "FAILED" || fresh.status === "COMPLETED")) {
        return null;
      }
      if (options?.allowFromFailed && fresh.status !== "FAILED") {
        return null;
      }
      if (options?.enforceCapacity) {
        await this.assertCapacityForResume(tx, fresh, targetStage.kind);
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
    await this.dispatchStageOrFail(claimed.updated, runtime, config);
    return true;
  }

  /**
   * Dispatches a stage the Task was already committed into. A throw here would otherwise leave the
   * Task RUNNING with nothing driving it, so it is failed (retryable) at that stage visit instead.
   */
  private async dispatchStageOrFail(
    task: TaskRow,
    providedRuntime?: ProjectRuntime,
    providedConfig?: ProjectConfigV3,
  ): Promise<void> {
    try {
      await this.dispatchStage(task, providedRuntime, providedConfig);
    } catch (err) {
      console.error(`[workflow] dispatch of stage ${task.stageId} for task ${task.id} failed:`, err);
      await this.deps.dbScope.forOrg(task.orgId).query((tx) =>
        failTask(
          task.id,
          `Failed to start stage "${task.stageId}": ${errorMessage(err)}. Retry to run the stage again.`,
          tx,
          this.deps.bus,
          { stageId: task.stageId, stageVisit: task.stageVisit },
        ),
      );
    }
  }

  async dispatchStage(task: TaskRow, providedRuntime?: ProjectRuntime, providedConfig?: ProjectConfigV3): Promise<void> {
    const runtime = providedRuntime ?? (await this.deps.registry.forProject(task.orgId, task.projectId));
    const config = providedConfig ?? parseSnapshotConfig(task.configSnapshot) ?? runtime.config;

    if (task.stageKind === "TODO" || task.stageKind === "DONE") return;

    const stage = config.pipeline.find((s) => s.id === task.stageId);
    if (!stage) {
      await this.deps.dbScope
        .forOrg(task.orgId)
        .query((tx) => failTask(task.id, `Stage "${task.stageId}" missing from pipeline`, tx, this.deps.bus));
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const planState = await orgDb.query(async (tx) => {
      const [pendingQ] = await tx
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
        await setStatus(task, "WAITING", { agent: "PLANNER" }, tx, this.deps.bus);
        return "waiting_q" as const;
      }

      const [latestAp] = await tx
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
        await setStatus(task, "WAITING", { approvalId: latestAp.id }, tx, this.deps.bus);
        return "waiting_ap" as const;
      }
      if (latestAp?.status === "APPROVED") {
        return "approved" as const;
      }
      return "launch" as const;
    });

    if (planState === "waiting_q" || planState === "waiting_ap") return;
    if (planState === "approved") {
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
    const orgDb = this.deps.dbScope.forOrg(task.orgId);
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await orgDb.query((tx) => updateTask(activeTask.id, { branchName }, tx));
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await orgDb.query((tx) => updateTask(activeTask.id, { branchName }, tx));
    }

    const comp = config.components.find((c) => c.id === stage.componentId);
    if (!comp || !comp.verify) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          `Component "${stage.componentId}" or its verify config was not found`,
          tx,
          this.deps.bus,
        ),
      );
      return;
    }

    const coverage = comp.verify.coverage;
    if (coverage?.enabled && coverage.writeTestsOnMiss) {
      const [existingWriter] = await orgDb.query((tx) =>
        tx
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
          .limit(1),
      );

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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await orgDb.query((tx) => updateTask(activeTask.id, { branchName }, tx));
    }

    const runId = randomUUID();
    const commandSummary = stage.commands.map((c) => c.command).join(" && ");

    const inserted = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, activeTask.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, activeTask.id)))
        .for("update")
        .limit(1);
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
        orgId,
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
    this.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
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
      scope,
    );

    await this.launchExecution(runId, "test", activeTask, runtime, config, stage, spec, runToken);
  }

  private async dispatchGitHubChecks(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    let activeTask = task;
    const branchName = activeTask.branchName;
    if (!branchName) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          "GITHUB_CHECKS requires a task branch (run DEVELOPMENT first)",
          tx,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        ),
      );
      return;
    }

    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          "GITHUB_CHECKS requires a connected GitHub App installation in Project Settings",
          tx,
          this.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        ),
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
        const taskRepo = this.repoForTask(activeTask, runtime);
        const prRef = await runtime.vcs.createOrUpdatePr(
          {
            owner: taskRepo.owner,
            repo: taskRepo.repo,
            head: branchName,
            base: taskRepo.defaultBranch,
            title: activeTask.title,
            body: prBody,
          },
          token,
        );
        activeTask = await orgDb.query((tx) =>
          updateTask(activeTask.id, { pullRequestNumber: prRef.number, pullRequestUrl: prRef.url }, tx),
        );
        if (prRef.created) {
          await this.deps.bus.emit(
            activeTask.id,
            "PR_CREATED",
            { number: prRef.number, url: prRef.url },
            scope,
          );
        }
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `GITHUB_CHECKS could not open pull request: ${errorMessage(err)}`,
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }
    }

    let existingRun = await orgDb.query((tx) =>
      tx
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
        .then((rows) => rows[0] ?? null),
    );

    if (!existingRun) {
      let headSha: string | null = null;
      try {
        headSha = await runtime.vcs.getBranchHeadSha(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            branch: branchName,
          },
          token,
        );
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `GITHUB_CHECKS failed to resolve branch SHA for "${branchName}": ${errorMessage(err)}`,
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      if (!headSha) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `Branch "${branchName}" was not found on GitHub`,
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      const runId = randomUUID();
      const commandSummary = describeGitHubChecksCommand(stage);
      const inserted = await orgDb.transaction(async (tx) => {
        await acquireTaskLock(tx, activeTask.id);
        const [fresh] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, activeTask.id)))
          .for("update")
          .limit(1);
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
            orgId,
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
        scope,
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const run = await orgDb.query((tx) =>
      tx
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
        .then((rows) => rows[0] ?? null),
    );

    if (!run) return;

    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      const msg = "GITHUB_CHECKS requires a connected GitHub App installation in Project Settings";
      await orgDb.query(async (tx) => {
        await tx
          .update(testRuns)
          .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
          .where(eq(testRuns.id, run.id));
        await failTask(task.id, msg, tx, this.deps.bus, {
          stageId: stage.id,
          stageVisit: task.stageVisit,
        });
      });
      return;
    }

    let headSha = extractHeadShaFromRef(run.executionRef);
    if (!headSha && task.branchName) {
      headSha = await runtime.vcs
        .getBranchHeadSha(
          { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, branch: task.branchName },
          token,
        )
        .catch(() => null);
    }
    if (!headSha) {
      const msg = "GITHUB_CHECKS could not determine commit SHA for branch";
      await orgDb.query(async (tx) => {
        await tx
          .update(testRuns)
          .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
          .where(eq(testRuns.id, run.id));
        await failTask(task.id, msg, tx, this.deps.bus, {
          stageId: stage.id,
          stageVisit: task.stageVisit,
        });
      });
      return;
    }

    const startedMs = (run.startedAt ?? task.stageEnteredAt).getTime();
    const elapsedMs = Math.max(0, Date.now() - startedMs);

    let checks;
    try {
      checks = await runtime.vcs.listCommitChecks(
        { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, ref: headSha },
        token,
      );
    } catch (err) {
      const errMsg = errorMessage(err);
      if (elapsedMs > stage.timeoutSec * 1000) {
        const msg = `GITHUB_CHECKS failed querying GitHub checks after ${stage.timeoutSec}s: ${errMsg}`;
        await orgDb.query((tx) =>
          tx
            .update(testRuns)
            .set({ status: "TIMED_OUT", exitCode: 1, durationMs: elapsedMs, error: msg, completedAt: new Date() })
            .where(eq(testRuns.id, run.id)),
        );
        await this.deps.bus.emit(
          task.id,
          "GITHUB_CHECKS_COMPLETED",
          { testRunId: run.id, stageId: stage.id, status: "TIMED_OUT", error: msg },
          scope,
        );
        await this.handleRejectToDevOrFail(task, runtime, config, stage, msg);
      } else {
        console.warn(`[workflow] listCommitChecks(${task.id}) failed (will retry): ${errMsg}`);
      }
      return;
    }

    const evalRes = evaluateGitHubChecks(checks, stage, elapsedMs, headSha);

    if (evalRes.state === "PENDING") {
      await orgDb.query((tx) =>
        tx
          .update(testRuns)
          .set({
            passed: evalRes.passed,
            failed: evalRes.failed,
            skipped: evalRes.skipped,
            durationMs: elapsedMs,
            summaryMarkdown: evalRes.summaryMarkdown,
          })
          .where(eq(testRuns.id, run.id)),
      );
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
          scope,
        );
      }
      return;
    }

    if (evalRes.state === "PASSED") {
      await orgDb.query((tx) =>
        tx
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
          .where(eq(testRuns.id, run.id)),
      );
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
        scope,
      );
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    const finalRunStatus = evalRes.state === "TIMED_OUT" ? ("TIMED_OUT" as const) : ("FAILED" as const);
    await orgDb.query((tx) =>
      tx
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
        .where(eq(testRuns.id, run.id)),
    );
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
      scope,
    );
    await this.handleRejectToDevOrFail(task, runtime, config, stage, evalRes.feedback);
  }

  private async dispatchAgentReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "AGENT_REVIEW" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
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
        scope,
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

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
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
          orgId,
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
      this.runOrgIds.set(item.runId, orgId);

      const runToken = mintRunTokenForStage(
        {
          runId: item.runId,
          orgId,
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
        scope,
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const { existing, approval } = await orgDb.query(async (tx) => {
      const [found] = await tx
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
      if (found) {
        return { existing: found, approval: found };
      }
      const [created] = await tx
        .insert(approvals)
        .values({
          orgId,
          taskId: task.id,
          stageId: stage.id,
          stageVisit: task.stageVisit,
          status: "PENDING",
        })
        .returning();
      return { existing: undefined, approval: created! };
    });

    if (!existing) {
      await this.deps.bus.emit(
        task.id,
        "APPROVAL_REQUESTED",
        { approvalId: approval.id, stageId: stage.id, stageVisit: task.stageVisit },
        scope,
      );
    }

    if (approval.status === "PENDING") {
      await orgDb.query((tx) => setStatus(task, "WAITING", { approvalId: approval.id }, tx, this.deps.bus));
      if (!existing && config.preview?.enabled && config.preview.autoStartOnHumanReview && task.branchName) {
        void this.preview.startPreview(orgId, task.id).catch((err) => {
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const matchingTargets = config.deployTargets.filter((t) => stage.deployTargetIds.includes(t.id));
    if (matchingTargets.length === 0) {
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    const existingRows = await orgDb.query((tx) =>
      tx
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.taskId, task.id),
            eq(deployments.stageId, stage.id),
            eq(deployments.stageVisit, task.stageVisit),
          ),
        ),
    );

    if (existingRows.length === 0) {
      let commitSha = task.mergedCommitSha;
      if (!commitSha) {
        const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
        if (!token) {
          await orgDb.query((tx) =>
            failTask(
              task.id,
              "DEPLOY requires mergedCommitSha or GitHub connection to read default branch SHA",
              tx,
              this.deps.bus,
            ),
          );
          return;
        }
        try {
          const taskRepo = this.repoForTask(task, runtime);
          commitSha = await runtime.vcs.getDefaultBranchSha(
            { owner: taskRepo.owner, repo: taskRepo.repo, defaultBranch: taskRepo.defaultBranch },
            token,
          );
        } catch (err) {
          await orgDb.query((tx) =>
            failTask(
              task.id,
              `DEPLOY could not read the default branch SHA: ${errorMessage(err)}`,
              tx,
              this.deps.bus,
              { stageId: stage.id, stageVisit: task.stageVisit },
            ),
          );
          return;
        }
      }

      await orgDb.query((tx) =>
        tx
          .insert(deployments)
          .values(
            matchingTargets.map((t) => ({
              orgId,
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
          .returning(),
      );
    }

    await this.evaluateDeployStage(task, runtime, config, { ignorePollInterval: true });
  }

  private async evaluateDeployStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    options?: { ignorePollInterval?: boolean },
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const rows = await pollDeploymentsForStage(this.deps, orgId, task, runtime, options);
    if (rows.length === 0 || rows.every((d) => d.status === "LIVE")) {
      await this.advanceToNextStage(task, runtime, config);
      return;
    }

    const failed = rows.find((d) => d.status === "FAILED");
    if (failed) {
      await orgDb.query((tx) =>
        failTask(
          task.id,
          `Deployment of ${failed.targetId} (${failed.provider}) failed${failed.error ? `: ${failed.error}` : ""}`,
          tx,
          this.deps.bus,
        ),
      );
      return;
    }

    if (Date.now() - task.stageEnteredAt.getTime() > TIMEOUTS.DEPLOYMENT) {
      for (const d of rows.filter((row) => !isTerminalDeployment(row))) {
        await orgDb.query((tx) =>
          tx
            .update(deployments)
            .set({ status: "TIMED_OUT", error: "Deployment timed out after 15 minutes" })
            .where(eq(deployments.id, d.id)),
        );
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
          scope,
        );
      }
      await orgDb.query((tx) =>
        failTask(task.id, "Deployment not live within 15 minutes", tx, this.deps.bus),
      );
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const runId = randomUUID();
    const prompt = await this.buildPromptForStage(task, config, stage, opts.runKind, opts.reviewerId);

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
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
        orgId,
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
    this.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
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
      scope,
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const comp = config.components.find((c) => c.id === stage.componentId);
    const commandSummary = comp?.verify?.tests.map((t) => t.command).join(" && ") ?? "";
    const runId = randomUUID();

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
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
        orgId,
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
    const headSha = await this.loadLatestDevCommitSha(orgId, activeTask.id);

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
    this.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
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
      scope,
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
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    this.inFlightLaunches.add(runId);
    try {
      const runSpecUrl = `${this.deps.workerControlPlaneUrl}/internal/runs/${runId}/spec`;
      if (this.sandboxManager.isEnabled()) {
        const sandbox = await this.sandboxManager.ensureSandbox(task, runtime, config, spec.repo.headSha ?? null);
        const updatedRows = await orgDb.query((tx) =>
          kind === "agent"
            ? tx
                .update(agentRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: agentRuns.id })
            : tx
                .update(testRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: testRuns.id }),
        );

        if (updatedRows.length === 0) {
          await this.sandboxManager.onRunCompleted(sandbox.id, runId).catch(() => undefined);
          return;
        }

        await this.sandboxManager.dispatchRun(sandbox, { runId, runSpecUrl, runToken });
        return;
      }

      const [orgRow] = await this.deps.dbScope.system().query((tx) =>
        tx
          .select({ efsAccessPointId: organizations.efsAccessPointId })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1),
      );

      const handle = await this.deps.executionPlane.launch({
        runId,
        orgId,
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
        ...(orgRow?.efsAccessPointId ? { efsAccessPointId: orgRow.efsAccessPointId } : {}),
      });

      const updatedRows = await orgDb.query((tx) =>
        kind === "agent"
          ? tx
              .update(agentRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: agentRuns.id })
          : tx
              .update(testRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: testRuns.id }),
      );

      if (updatedRows.length === 0) {
        // Run was cancelled or settled while launch() was in flight; clean up container.
        await this.deps.executionPlane.stop(handle.executionRef).catch(() => undefined);
      }
    } catch (err) {
      const msg = errorMessage(err);
      const now = new Date();
      const updatedRows = await orgDb.query(async (tx) => {
        const rows =
          kind === "agent"
            ? await tx
                .update(agentRuns)
                .set({ status: "FAILED", error: msg, completedAt: now })
                .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: agentRuns.id })
            : await tx
                .update(testRuns)
                .set({ status: "FAILED", error: msg, completedAt: now })
                .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: testRuns.id });
        if (rows.length > 0) {
          await failTask(task.id, `Failed to launch execution: ${msg}`, tx, this.deps.bus, {
            stageId: stage.id,
            stageVisit: task.stageVisit,
          });
        }
        return rows;
      });
      this.activeRunSpecs.delete(runId);
      this.runOrgIds.delete(runId);
      void updatedRows;
    } finally {
      this.inFlightLaunches.delete(runId);
    }
  }

  private async loadLatestDevCommitSha(orgId: string, taskId: string): Promise<string | undefined> {
    const devEvents = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
        .orderBy(desc(events.createdAt)),
    );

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
      chatUrl: `${base}/internal/runs/${input.runId}/chat`,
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
      const answeredQs = await this.deps.dbScope.forOrg(task.orgId).query((tx) =>
        tx
          .select()
          .from(questions)
          .where(and(eq(questions.taskId, task.id), eq(questions.status, "ANSWERED")))
          .orderBy(asc(questions.createdAt)),
      );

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
      const verificationSummary = await this.loadPipelineVerificationSummary(task.orgId, task.id);
      if (verificationSummary) sections.push(verificationSummary);
      return sections.join("\n\n");
    }

    return null;
  }

  private async loadPipelineVerificationSummary(orgId: string, taskId: string): Promise<string | null> {
    const { devEvents, allTestRuns } = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [evts, tests] = await Promise.all([
        tx
          .select()
          .from(events)
          .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
          .orderBy(desc(events.createdAt)),
        tx
          .select()
          .from(testRuns)
          .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["COMPLETED", "FAILED"])))
          .orderBy(desc(testRuns.createdAt)),
      ]);
      return { devEvents: evts, allTestRuns: tests };
    });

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
    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) return null;

    if (task.pullRequestNumber) {
      const files = await runtime.vcs
        .getPullRequestFiles(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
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
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            base: runtime.primaryRepo.defaultBranch,
            head: task.branchName,
          },
          token,
        )
        .catch(() => null);
      if (files && files.length > 0) return files;
    }

    return null;
  }

  private async requireVcsToken(runtime: ProjectRuntime): Promise<string> {
    const token = await runtime.resolveVcsToken();
    if (token && token.trim().length > 0) return token;
    if (env.SDLC_FAKES) return "fake-token";
    throw new HttpError(
      422,
      `Missing GitHub App installation for ${runtime.primaryRepo.owner}/${runtime.primaryRepo.repo}. Connect one in Project Settings.`,
    );
  }

  /**
   * Repository a Task's PR and merge operations target. The repo set frozen on the Task at Start
   * wins over the live project, so editing the project cannot redirect an in-flight Task's PR number
   * to another repository. Tasks started before snapshots existed use the live primary repository.
   */
  private repoForTask(
    task: Pick<TaskRow, "repoSnapshot">,
    runtime: ProjectRuntime,
  ): { owner: string; repo: string; defaultBranch: string } {
    const snapshot = parseRepoSnapshot(task.repoSnapshot);
    const entry = snapshot?.find((r) => r.key === runtime.primaryRepo.key) ?? snapshot?.[0];
    if (entry) return { owner: entry.owner, repo: entry.repo, defaultBranch: entry.defaultBranch };
    return {
      owner: runtime.primaryRepo.owner,
      repo: runtime.primaryRepo.repo,
      defaultBranch: runtime.primaryRepo.defaultBranch,
    };
  }

  /**
   * Runs a claim that may move a Task into a slot-holding state. Like `start()`, it runs in a system
   * transaction holding the global start lock, so the capacity counts (which span organizations) and
   * the claim are atomic. Callers take the per-task lock inside `fn`; the global lock always comes first.
   */
  private capacityTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
    return this.deps.dbScope.system().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GLOBAL_START_LOCK_KEY})`);
      return fn(tx);
    });
  }

  /**
   * Project / organization / platform caps, shared by every path that moves a Task into a
   * slot-holding state. Must run inside `capacityTransaction` (or `start()`'s equivalent). The Task
   * being moved is excluded so it can never count against itself.
   */
  private async assertTaskCapacity(
    tx: DbExecutor,
    orgId: string,
    project: Pick<ProjectRow, "id" | "name" | "maxConcurrentTasks">,
    taskId: string,
  ): Promise<void> {
    const [orgRow] = await tx
      .select({ id: organizations.id, maxConcurrentTasks: organizations.maxConcurrentTasks })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!orgRow) throw new HttpError(404, "Organization not found");

    const activeFilter = and(activeTasksCondition(), ne(tasks.id, taskId));

    const projectActive = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.orgId, orgId), eq(tasks.projectId, project.id), activeFilter));

    const projectLimit = project.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS;
    if (projectActive.length >= projectLimit) {
      throw new HttpError(
        409,
        `Max task limit reached for ${project.name} (${projectActive.length} of ${projectLimit} active). Increase the limit in Settings to start more tasks.`,
        MAX_CONCURRENT_TASKS_ERROR_CODE,
      );
    }

    const orgActive = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.orgId, orgId), activeFilter));
    const orgLimit = orgRow.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS;
    if (orgActive.length >= orgLimit) {
      throw new HttpError(
        409,
        `Organization task limit reached (${orgActive.length} of ${orgLimit} active).`,
        MAX_CONCURRENT_TASKS_ERROR_CODE,
      );
    }

    const globalActive = await tx.select({ id: tasks.id }).from(tasks).where(activeFilter);
    if (globalActive.length >= this.maxGlobalConcurrentTasks) {
      throw new HttpError(
        429,
        "Platform capacity limit reached. Please retry shortly.",
        MAX_CONCURRENT_TASKS_ERROR_CODE,
      );
    }
  }

  /**
   * Capacity gate for retry / send-back / answer / approval paths. A Task that already holds a slot
   * (RUNNING or PAUSED in an executing stage) is not re-checked, and a move into a stage that holds
   * no slot (DEPLOY) needs none.
   */
  private async assertCapacityForResume(tx: DbExecutor, task: TaskRow, targetStageKind: string): Promise<void> {
    if (taskHoldsSlot(task) || !stageKindHoldsSlot(targetStageKind)) return;
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, maxConcurrentTasks: projects.maxConcurrentTasks })
      .from(projects)
      .where(and(eq(projects.orgId, task.orgId), eq(projects.id, task.projectId)))
      .limit(1);
    if (!project) throw new HttpError(404, `Project not found: ${task.projectId}`);
    await this.assertTaskCapacity(tx, task.orgId, project, task.id);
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

  async createTask(orgId: string, input: CreateTaskInput): Promise<TaskRow> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const runtime = await this.deps.registry.forProject(orgId, input.projectId);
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
      const token = await this.requireVcsToken(runtime);
      const pr = await vcs.getPullRequest({ owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, pullNumber: number }, token);
      if (pr.merged || pr.state !== "open") {
        throw new HttpError(422, `PR #${number} is ${pr.merged ? "merged" : pr.state}; only open PRs can be adopted.`);
      }
      await this.throwIfDuplicate(orgId, project.id, pr.number, undefined, input.force, pr.head);

      const [task] = await orgDb.query((tx) =>
        syncTaskReposAfter(
          tx,
          tx
            .insert(tasks)
            .values({
              id,
              orgId,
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
            .returning(),
        ),
      );

      this.deps.bus.bindTaskScope(id, orgId, project.id);
      await vcs
        .commentOnPr(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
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
      const token = await this.requireVcsToken(runtime);
      const issue = await vcs.getIssue({ owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, issueNumber: number }, token);
      await this.throwIfDuplicate(orgId, project.id, undefined, issue.number, input.force);
      const title = issue.title.slice(0, 200);
      const branchName = renderBranchName(config.vcs.branchTemplate, id, title, issue.number);

      const [task] = await orgDb.query((tx) =>
        syncTaskReposAfter(
          tx,
          tx
            .insert(tasks)
            .values({
              id,
              orgId,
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
            .returning(),
        ),
      );

      this.deps.bus.bindTaskScope(id, orgId, project.id);
      await vcs
        .commentOnIssue(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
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

    const [task] = await orgDb.query((tx) =>
      tx
        .insert(tasks)
        .values({
          id,
          orgId,
          projectId: project.id,
          title: input.title!,
          description: input.description,
          stageId: "TODO",
          stageKind: "TODO",
          stageVisit: 1,
          status: "READY",
          configHash,
          configSnapshot: config,
          stageEnteredAt: new Date(),
        })
        .returning(),
    );

    this.deps.bus.bindTaskScope(id, orgId, project.id);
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
    await this.deps.bus.emit(task.id, "TASK_CREATED", { task: boardTask }, {
      orgId: task.orgId,
      projectId: task.projectId,
    });
  }

  private async throwIfDuplicate(
    orgId: string,
    projectId: string,
    pullNumber?: number,
    issueNumber?: number,
    force?: boolean,
    branchName?: string,
  ): Promise<void> {
    const isPrOrBranch = pullNumber != null || Boolean(branchName);
    if (force && !isPrOrBranch) return;
    const conditions: ReturnType<typeof eq>[] = [];
    if (pullNumber != null) conditions.push(eq(tasks.pullRequestNumber, pullNumber));
    if (issueNumber != null && !force) conditions.push(eq(tasks.issueNumber, issueNumber));
    if (branchName) conditions.push(eq(tasks.branchName, branchName));
    if (conditions.length === 0) return;

    const [existing] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ id: tasks.id, title: tasks.title, stageId: tasks.stageId })
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.projectId, projectId), orConditions(conditions)))
        .limit(1),
    );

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

  async activeTasks(orgId: string, projectId?: string): Promise<TaskRow[]> {
    const baseCond = and(eq(tasks.orgId, orgId), activeTasksCondition());
    const cond = projectId ? and(eq(tasks.projectId, projectId), baseCond) : baseCond;
    return this.deps.dbScope.forOrg(orgId).query((tx) => tx.select().from(tasks).where(cond).orderBy(asc(tasks.createdAt)));
  }

  async orgActiveTaskCount(orgId: string): Promise<number> {
    const active = await this.activeTasks(orgId);
    return active.length;
  }

  async start(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const { updatedTask, firstStage, config, project } = await this.deps.dbScope.system().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GLOBAL_START_LOCK_KEY})`);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      if (task.stageKind !== "TODO" || task.status !== "READY") {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      // FOR SHARE: a concurrent repository change (which locks the row and refuses while Tasks are in
      // flight) either sees this Task as started or is fully applied before the snapshot below.
      const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, task.projectId)))
        .for("share")
        .limit(1);
      if (!project) throw new HttpError(404, `Project not found: ${task.projectId}`);
      if (project.archivedAt) {
        throw new HttpError(409, `Project "${project.name}" is archived. Restore it before starting tasks.`);
      }

      await this.assertTaskCapacity(tx, orgId, project, task.id);

      const config = ProjectConfigV3Schema.parse(project.config);
      const firstStage = config.pipeline[0];
      if (!firstStage) {
        throw new HttpError(409, `Project "${project.name}" pipeline has no stages.`);
      }
      const now = new Date();
      // Persist the primary repo row first so the snapshot always carries a stored (stable) repo key,
      // never one synthesized from the repository's current name.
      await syncProjectPrimaryRepo(tx, project);
      const repoSnapshot = toRepoSnapshot(await loadProjectRepos(tx, project));

      const [updated] = await tx
        .update(tasks)
        .set({
          configHash: project.configHash,
          configSnapshot: config,
          repoSnapshot,
          stageId: firstStage.id,
          stageKind: firstStage.kind,
          stageVisit: 1,
          status: "RUNNING",
          stageEnteredAt: now,
          error: null,
          updatedAt: now,
        })
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id), eq(tasks.stageKind, "TODO"), eq(tasks.status, "READY")))
        .returning();
      if (!updated) {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      return { updatedTask: updated, firstStage, config, project };
    });

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: project.id };
    this.deps.bus.bindTaskScope(updatedTask.id, orgId, project.id);

    // The Task is committed RUNNING from here on: a failure to load the runtime must fail it, not strand it.
    let runtime: ProjectRuntime;
    try {
      runtime = await this.deps.registry.forProject(orgId, project.id);
    } catch (err) {
      return orgDb.query(async (tx) => {
        await failTask(
          updatedTask.id,
          `Failed to load the project runtime: ${errorMessage(err)}. Retry to start the stage again.`,
          tx,
          this.deps.bus,
          { stageId: firstStage.id, stageVisit: 1 },
        );
        return requireTask(orgId, updatedTask.id, tx, this.deps.bus);
      });
    }
    let currentTask = updatedTask;

    if (config.vcs.createIssueOnTask && !currentTask.issueNumber) {
      const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
      if (token) {
        try {
          const issue = await runtime.vcs.createIssue(
            {
              owner: runtime.primaryRepo.owner,
              repo: runtime.primaryRepo.repo,
              title: currentTask.title,
              body: `${currentTask.description || "_No description._"}\n\n---\nOpened by the SDLC control plane: ${this.controlPlanePublicUrl}/tasks/${currentTask.id}`,
            },
            token,
          );
          currentTask = await orgDb.query((tx) =>
            updateTask(currentTask.id, { issueNumber: issue.number, issueUrl: issue.url }, tx),
          );
        } catch (err) {
          return orgDb.query(async (tx) => {
            await failTask(
              currentTask.id,
              `Failed to create GitHub issue: ${errorMessage(err)}`,
              tx,
              this.deps.bus,
              { stageId: firstStage.id, stageVisit: 1 },
            );
            return requireTask(orgId, currentTask.id, tx, this.deps.bus);
          });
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
      scope,
    );
    await this.deps.bus.emit(
      currentTask.id,
      "STAGE_ENTERED",
      { stageId: firstStage.id, stageKind: firstStage.kind, stageVisit: 1 },
      scope,
    );

    await this.withTaskChain(currentTask.id, async () => {
      const fresh = await orgDb.query((tx) => getTask(orgId, currentTask.id, tx, this.deps.bus));
      if (!fresh || fresh.status !== "RUNNING" || fresh.stageId !== firstStage.id || fresh.stageVisit !== 1) {
        return;
      }
      await this.dispatchStageOrFail(fresh, runtime, config);
    });
    return orgDb.query((tx) => requireTask(orgId, currentTask.id, tx, this.deps.bus));
  }

  async retry(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    const scope = { orgId, projectId: preTask.projectId };
    const runtime = await this.deps.registry.forProject(orgId, preTask.projectId);
    const config = parseSnapshotConfig(preTask.configSnapshot) ?? runtime.config;

    const claimed = await this.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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

      // DEPLOY holds no slot and a HUMAN_REVIEW retry only re-opens the approval or finishes an already
      // approved merge; every other retry re-runs an executing stage and must fit under the caps.
      await this.assertCapacityForResume(tx, task, task.stageKind);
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
      scope,
    );

    if (claimed.mode === "deploy") {
      await this.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        { status: "RUNNING", from: "FAILED", to: "RUNNING", stageId: claimed.prev.stageId, stageKind: claimed.prev.stageKind },
        scope,
      );
      await this.withTaskChain(taskId, () => this.dispatchStageOrFail(claimed.updated, runtime, config));
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    }

    if (claimed.mode === "human") {
      if (claimed.approvedHumanStage) {
        const humanStage = claimed.approvedHumanStage;
        await this.withTaskChain(taskId, () =>
          this.completeApprovedHumanReview(claimed.updated, runtime, config, humanStage),
        );
      } else {
        await this.withTaskChain(taskId, () => this.dispatchStageOrFail(claimed.updated, runtime, config));
      }
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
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
      scope,
    );
    await this.withTaskChain(taskId, () => this.dispatchStageOrFail(claimed.updated, runtime, config));
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  /**
   * Retry with a fresh branch: generates `-r2` / `-r3` avoiding collision,
   * clears PR refs, resets to the DEVELOPMENT stage (`stageVisit + 1`), and dispatches DEVELOPMENT.
   */
  async retryWithNewBranch(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    const scope = { orgId, projectId: task.projectId };
    const retryable = retryWithNewBranchAvailability(toTaskSummary(task));
    if (!retryable.allowed) throw new HttpError(409, retryable.reason);

    const runtime = await this.deps.registry.forProject(orgId, task.projectId);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const devStage =
      this.findPrecedingDevelopmentStage(config.pipeline, task.stageId) ??
      config.pipeline.find((s): s is Extract<StageConfig, { kind: "DEVELOPMENT" }> => s.kind === "DEVELOPMENT");

    if (!devStage) {
      throw new HttpError(409, "Pipeline has no DEVELOPMENT stage to retry on a new branch.");
    }

    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    let candidate = nextRetryBranchName(
      task.branchName,
      task.id,
      task.title,
      config.vcs.branchTemplate,
      task.issueNumber,
    );
    const retryRepo = this.repoForTask(task, runtime);
    if (token) {
      for (let i = 0; i < 10; i += 1) {
        const exists = await runtime.vcs
          .branchExists({ owner: retryRepo.owner, repo: retryRepo.repo, branch: candidate }, token)
          .catch(() => false);
        if (!exists) break;
        candidate = nextRetryBranchName(candidate, task.id, task.title, config.vcs.branchTemplate, task.issueNumber);
      }
    }

    const claimed = await this.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!fresh) throw new HttpError(404, "Task not found");
      const freshRetryable = retryWithNewBranchAvailability(toTaskSummary(fresh));
      if (!freshRetryable.allowed) throw new HttpError(409, freshRetryable.reason);
      await this.assertCapacityForResume(tx, fresh, "DEVELOPMENT");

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
      scope,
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

    await this.withTaskChain(taskId, () => this.dispatchStageOrFail(claimed.updated, runtime, config));
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async sendBackToDevelopment(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    const config = parseSnapshotConfig(task.configSnapshot);
    const sendable = sendBackAvailability(toTaskSummary(task), { configSnapshot: config });
    if (!sendable.allowed) throw new HttpError(409, sendable.reason);

    const runtime = await this.deps.registry.forProject(orgId, task.projectId);
    const effectiveConfig = config ?? runtime.config;
    const devStage = this.findPrecedingDevelopmentStage(effectiveConfig.pipeline, task.stageId);
    if (!devStage) {
      throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to send back to.");
    }

    let feedback = "Sent back to Development by operator.";
    if (task.stageKind === "AGENT_REVIEW") {
      const cycleReviews = await orgDb.query((tx) => reviewsForLatestReviewCycle(task.id, tx));
      feedback = formatReviewRejectFeedback("Sent back to Development by operator", cycleReviews);
    } else {
      const [latestTr] = await orgDb.query((tx) =>
        tx
          .select()
          .from(testRuns)
          .where(and(eq(testRuns.taskId, task.id), ne(testRuns.status, "CANCELLED")))
          .orderBy(desc(testRuns.createdAt))
          .limit(1),
      );
      if (latestTr) {
        feedback = latestTr.summaryMarkdown || latestTr.error || `Stage ${task.stageId} failed (exit ${latestTr.exitCode ?? "?"}).`;
      }
    }

    const transitioned = await this.withTaskChain(taskId, () =>
      this.jumpToStage(task, runtime, effectiveConfig, devStage, {
        pendingFeedback: feedback,
        allowFromFailed: true,
        enforceCapacity: true,
      }),
    );
    if (!transitioned) {
      throw new HttpError(409, "Task state changed concurrently.");
    }
    await this.preview.stopPreview(orgId, taskId, "Sent back to Development").catch(() => undefined);
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async pauseTask(orgId: string, taskId: string, input: PauseTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const result = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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
            orgId,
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

    const scope = { orgId, projectId: result.task.projectId };
    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: "PAUSE",
          })
          .catch((err) => {
            console.warn(`[workflow] PAUSE control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
      await this.deps.bus.emit(
        taskId,
        "AGENT_PAUSE_REQUESTED",
        { agentRunId: item.runId, commandId: item.commandId },
        scope,
      );
    }

    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async resumeTask(orgId: string, taskId: string, input: ResumeTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const result = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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
            orgId,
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
        void this.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: "RESUME",
          })
          .catch((err) => {
            console.warn(`[workflow] RESUME control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
    }

    // Note: worker polls GET /control and sends POST /state { state: "RUNNING" },
    // which emits AGENT_RUN_RESUMED and TASK_STATUS_CHANGED post-commit.
    return result.task;
  }

  async steerTask(orgId: string, taskId: string, input: SteerTaskInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const result = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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
        delivery: ChatDeliveryMode;
        skillName: string | null;
        skillKind: "skill" | "command" | null;
        sandboxId: string | null;
        chatRow: AgentChatItemRow | null;
      }> = [];
      for (const run of targets) {
        const delivery: ChatDeliveryMode = input.delivery
          ? input.delivery
          : input.pauseFirst || run.status !== "PAUSED"
            ? "interrupt"
            : "steer";
        const kind =
          delivery === "interrupt" && (input.pauseFirst || run.status !== "PAUSED")
            ? ("PAUSE_AND_STEER" as const)
            : ("STEER" as const);
        const skillName = input.skill ?? null;
        const skillKind = skillName ? (input.skillKind ?? "skill") : null;

        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            orgId,
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind,
            message: input.message,
            delivery,
            skillName,
            skillKind,
            status: "PENDING",
          })
          .returning();

        const [chatSeqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentChatItems.seq}), 0)` })
          .from(agentChatItems)
          .where(eq(agentChatItems.agentRunId, run.id));
        const nextChatSeq = Number(chatSeqRow?.maxSeq ?? 0) + 1;
        const [chatRow] = await tx
          .insert(agentChatItems)
          .values({
            orgId,
            taskId,
            agentRunId: run.id,
            seq: nextChatSeq,
            itemKey: null,
            kind: "user",
            role: "user",
            text: input.message,
            delivery,
            skillName,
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

        if (cmd) {
          createdCommands.push({
            runId: run.id,
            commandId: cmd.id,
            kind,
            delivery,
            skillName,
            skillKind,
            sandboxId: run.sandboxId,
            chatRow: chatRow ?? null,
          });
        }
      }

      return { task, createdCommands };
    });

    const scope = { orgId, projectId: result.task.projectId };
    for (const item of result.createdCommands) {
      if (item.chatRow) {
        this.deps.bus.chat(taskId, toAgentChatItemDto(item.chatRow), scope);
      }
      if (item.sandboxId) {
        void this.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: item.kind,
            message: input.message,
            delivery: item.delivery,
            skillName: item.skillName,
            skillKind: item.skillKind,
          })
          .catch((err) => {
            console.warn(`[workflow] ${item.kind} control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
      await this.deps.bus.emit(
        taskId,
        "AGENT_STEER_REQUESTED",
        {
          agentRunId: item.runId,
          commandId: item.commandId,
          kind: item.kind,
          delivery: item.delivery,
          skillName: item.skillName,
          message: input.message,
        },
        scope,
      );
    }

    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async getWorkerControl(runId: string): Promise<WorkerControlResponse | null> {
    if (!isUuid(runId)) return null;
    const [run] = await this.deps.dbScope.system().query((tx) =>
      tx
        .select({ id: agentRuns.id, orgId: agentRuns.orgId, controlState: agentRuns.controlState })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1),
    );
    if (!run) return null;

    const commands = await this.deps.dbScope.forOrg(run.orgId).query((tx) =>
      tx
        .select()
        .from(agentRunCommands)
        .where(
          and(
            eq(agentRunCommands.agentRunId, runId),
            inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
          ),
        )
        .orderBy(asc(agentRunCommands.seq)),
    );

    return {
      controlState: run.controlState,
      commands: commands.map(toAgentRunCommandDto),
      maxIdlePauseMs: env.MAX_PAUSED_RUN_MIN * 60_000,
    };
  }

  async handleWorkerState(runId: string, report: WorkerStateReport): Promise<void> {
    if (!isUuid(runId)) return;

    const committed = await this.deps.dbScope.system().transaction(async (tx) => {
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
    const scope = { orgId: task.orgId, projectId: task.projectId };

    if (pausedNow) {
      await this.deps.bus.emit(
        task.id,
        "AGENT_RUN_PAUSED",
        { agentRunId: updatedRun.id, opencodeSessionId: updatedRun.opencodeSessionId },
        scope,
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
        scope,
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
          scope,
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
        scope,
      );
    }
    if (hasUsageReport) {
      this.deps.bus.usage(task.id, updatedRun.id, reconcileAgentRunUsage(updatedRun), scope);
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

    const [updated] = await this.deps.dbScope.system().query((tx) =>
      tx
        .update(agentRuns)
        .set({
          proxyInputTokens: sql`${agentRuns.proxyInputTokens} + ${delta.inputTokens}`,
          proxyOutputTokens: sql`${agentRuns.proxyOutputTokens} + ${delta.outputTokens}`,
          proxyReasoningTokens: sql`${agentRuns.proxyReasoningTokens} + ${delta.reasoningTokens}`,
          proxyCacheReadTokens: sql`${agentRuns.proxyCacheReadTokens} + ${delta.cacheReadTokens}`,
          proxyCacheWriteTokens: sql`${agentRuns.proxyCacheWriteTokens} + ${delta.cacheWriteTokens}`,
        })
        .where(eq(agentRuns.id, runId))
        .returning(),
    );

    if (!updated) return;
    const usage: TokenUsage = reconcileAgentRunUsage(updated);
    const orgDb = this.deps.dbScope.forOrg(updated.orgId);
    if (usage.costUsd !== updated.costUsd || usage.pricingTier !== updated.pricingTier) {
      await orgDb.query((tx) =>
        tx
          .update(agentRuns)
          .set({ costUsd: usage.costUsd, pricingTier: usage.pricingTier })
          .where(
            and(
              eq(agentRuns.id, runId),
              lte(agentRuns.proxyInputTokens, updated.proxyInputTokens),
              lte(agentRuns.proxyOutputTokens, updated.proxyOutputTokens),
            ),
          ),
      );
    }
    let projectId = this.activeRunSpecs.get(runId)?.projectId;
    if (!projectId) {
      const [taskRow] = await orgDb.query((tx) =>
        tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.orgId, updated.orgId), eq(tasks.id, updated.taskId)))
          .limit(1),
      );
      projectId = taskRow?.projectId;
    }
    this.deps.bus.usage(
      updated.taskId,
      updated.id,
      usage,
      projectId ? { orgId: updated.orgId, projectId } : { orgId: updated.orgId },
    );
  }

  async stop(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const stopped = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const stoppable = stopAvailability(task);
      if (!stoppable.allowed) throw new HttpError(409, stoppable.reason);

      const now = new Date();
      const [updated] = await tx
        .update(tasks)
        .set({ status: "FAILED", error: "Stopped by operator", updatedAt: now })
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId), inArray(tasks.status, ["RUNNING", "PAUSED"])))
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

    await this.cleanupCancelledRuns(orgId, taskId, stopped.cancelledAgent, stopped.cancelledTest);
    await this.preview.stopPreview(orgId, taskId, "Task stopped by operator").catch(() => undefined);
    await this.sandboxManager
      .stopSandboxForTask(orgId, taskId, "Stopped by operator", { saveHandoff: true })
      .catch(() => undefined);

    const scope = { orgId, projectId: stopped.prev.projectId };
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
      scope,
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
      scope,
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
    orgId: string,
    taskId: string,
    cancelledAgent: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
    cancelledTest: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
  ): Promise<void> {
    for (const r of cancelledAgent) {
      await this.flushLogBufferArtifact(orgId, taskId, r.stageId, r.id, true).catch(() => undefined);
      this.activeRunSpecs.delete(r.id);
      this.runOrgIds.delete(r.id);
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
      await this.flushLogBufferArtifact(orgId, taskId, r.stageId, r.id, false).catch(() => undefined);
      this.activeRunSpecs.delete(r.id);
      this.runOrgIds.delete(r.id);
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

  private async cancelActiveRuns(orgId: string, taskId: string, reason: string): Promise<void> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const now = new Date();
    const cancelledPatch = { status: "CANCELLED" as const, completedAt: now, error: reason };

    const [cancelledAgent, cancelledTest] = await orgDb.query((tx) =>
      Promise.all([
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
      ]),
    );

    await this.cleanupCancelledRuns(orgId, taskId, cancelledAgent, cancelledTest);
  }

  async deleteTask(orgId: string, taskId: string, input: DeleteTaskInput): Promise<DeleteTaskResult> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));

    if (task.status === "RUNNING" || task.status === "PAUSED") {
      await this.stop(orgId, taskId).catch(() => undefined);
    }
    await this.cancelActiveRuns(orgId, taskId, "Task deleted");
    await this.flushPendingStopsForTask(taskId);
    await this.preview.stopPreview(orgId, taskId, "Task deleted").catch(() => undefined);
    await this.sandboxManager.stopSandboxesForTask(orgId, taskId, "Task deleted").catch(() => undefined);

    let issuesClosed = 0;
    let pullRequestsClosed = 0;
    if (
      (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) ||
      (input.closeIssue && task.issueNumber)
    ) {
      const runtime = await this.deps.registry.forProject(orgId, task.projectId);
      const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
      if (token) {
        if (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) {
          await runtime.vcs
            .closePullRequest(
              { ...this.repoForTask(task, runtime), pullNumber: task.pullRequestNumber },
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
              { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, issueNumber: task.issueNumber },
              token,
            )
            .then(() => {
              issuesClosed += 1;
            })
            .catch(() => undefined);
        }
      }
    }

    await this.deps.bus.emit(taskId, "TASK_DELETED", { title: task.title }, { orgId, projectId: task.projectId });
    await orgDb.query((tx) => tx.delete(tasks).where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId))));
    await TenantArtifactStore.forOrg(this.deps.artifacts, orgId).deletePrefix(`tasks/${taskId}/`).catch(() => undefined);
    this.dropTaskState(taskId);
    this.deps.bus.unbindTask(taskId);
    return { id: task.id, title: task.title, issuesClosed, pullRequestsClosed };
  }

  async answerQuestion(orgId: string, taskId: string, questionId: string, answer: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(questionId)) throw new HttpError(404, "Question not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const claimed = await this.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const now = new Date();
      const [prevTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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
      // Answering resumes the planner, so the Task takes an execution slot again.
      await this.assertCapacityForResume(tx, prevTask, prevTask.stageKind);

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

    const scope = { orgId, projectId: claimed.prevTask.projectId };
    this.deps.bus.bindTaskScope(taskId, orgId, claimed.prevTask.projectId);
    await this.deps.bus.emit(taskId, "QUESTION_ANSWERED", { questionId, answer }, scope);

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
        scope,
      );
      await this.withTaskChain(taskId, () => this.dispatchStageOrFail(resumed));
    }
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async humanReviewAction(orgId: string, taskId: string, input: HumanReviewInput): Promise<TaskRow> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const approval = await orgDb.query(async (tx) => {
      const task = await requireTask(orgId, taskId, tx, this.deps.bus);
      if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
        throw new HttpError(409, `Task is not WAITING in HUMAN_REVIEW (currently ${task.stageId} · ${task.status}).`);
      }
      const [found] = await tx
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
      return found;
    });

    if (!approval) {
      throw new HttpError(409, "No pending approval found for the current stage.");
    }
    return this.decideApproval(orgId, taskId, approval.id, input);
  }

  async decideApproval(orgId: string, taskId: string, approvalId: string, input: HumanReviewInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(approvalId)) throw new HttpError(404, "Approval not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    const runtime = await this.deps.registry.forProject(orgId, preTask.projectId);
    const feedback = input.decision === "REJECTED" ? input.feedback : null;

    const claimed = await this.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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

      // Every decision except approving a HUMAN_REVIEW puts an agent back to work (next stage, a
      // re-plan, or DEVELOPMENT), so it must fit under the caps. Approving a HUMAN_REVIEW only merges
      // the PR and needs no execution slot.
      if (!(stage.kind === "HUMAN_REVIEW" && input.decision === "APPROVED")) {
        await this.assertCapacityForResume(tx, task, devStage?.kind ?? stage.kind);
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

    const scope = { orgId, projectId: claimed.prevTask.projectId };
    await this.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId, decision: input.decision, feedback },
      scope,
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
        scope,
      );
      await this.withTaskChain(taskId, () =>
        this.advanceToNextStage(claimed.updatedTask, runtime, claimed.config),
      );
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    }

    if (claimed.mode === "planning_rejected" || claimed.mode === "human_rejected") {
      if (claimed.mode === "human_rejected") {
        await this.preview.stopPreview(orgId, taskId, "Changes requested in Human Review").catch(() => undefined);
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
        this.dispatchStageOrFail(claimed.updatedTask, runtime, claimed.config),
      );
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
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
      scope,
    );
    await this.withTaskChain(taskId, () =>
      this.completeApprovedHumanReview(claimed.updatedTask, runtime, claimed.config, humanStage),
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  private async completeApprovedHumanReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "HUMAN_REVIEW" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    await this.preview.stopPreview(orgId, task.id, "Approved in Human Review").catch(() => undefined);
    let activeTask = await orgDb.query((tx) =>
      setStatus(task, "RUNNING", { merging: stage.allowMerge }, tx, this.deps.bus),
    );

    if (stage.allowMerge && !activeTask.mergedCommitSha) {
      if (!activeTask.pullRequestNumber || !activeTask.branchName) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            "Approved Task has no pull request to merge",
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      const pullNumber = activeTask.pullRequestNumber;
      const branchName = activeTask.branchName;
      try {
        // Inside the try: a failing token mint must fail the Task (retryable), not strand it RUNNING.
        const token = await this.requireVcsToken(runtime);
        const taskRepo = this.repoForTask(activeTask, runtime);
        const prInput = { owner: taskRepo.owner, repo: taskRepo.repo, pullNumber };
        const changedFiles = await runtime.vcs.getPullRequestFiles(prInput, token).catch(() => [] as string[]);

        const { sha, alreadyMerged } = await this.mergeOrAdoptPr(runtime, taskRepo, pullNumber, activeTask.title, token);

        await runtime.vcs
          .deleteBranch({ owner: taskRepo.owner, repo: taskRepo.repo, branch: branchName }, token)
          .catch(() => undefined);

        const [mergedTask] = await orgDb.query((tx) =>
          syncTaskReposAfter(
            tx,
            tx
              .update(tasks)
              .set({ mergedCommitSha: sha, updatedAt: new Date() })
              .where(
                and(
                  eq(tasks.orgId, orgId),
                  eq(tasks.id, activeTask.id),
                  eq(tasks.stageId, stage.id),
                  eq(tasks.stageVisit, activeTask.stageVisit),
                  notInArray(tasks.status, ["FAILED", "COMPLETED"]),
                ),
              )
              .returning(),
          ),
        );
        if (!mergedTask) return;
        activeTask = mergedTask;

        await this.deps.bus.emit(
          activeTask.id,
          "MERGED",
          { sha, pullRequestNumber: activeTask.pullRequestNumber, changedFiles, alreadyMerged },
          scope,
        );
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `Failed to merge PR: ${errorMessage(err)}`,
            tx,
            this.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }
    }

    await this.advanceToNextStage(activeTask, runtime, config);
  }

  /**
   * Idempotent merge. A previous attempt may have merged the PR without `mergedCommitSha` being
   * persisted (process death, Stop, or a failed write in between), so the PR state is read first and an
   * already-merged PR is adopted instead of merged again. A merge the provider refuses because the PR
   * turned out to be merged meanwhile is adopted the same way.
   */
  private async mergeOrAdoptPr(
    runtime: ProjectRuntime,
    repo: { owner: string; repo: string; defaultBranch: string },
    pullNumber: number,
    commitTitle: string,
    token: string,
  ): Promise<{ sha: string; alreadyMerged: boolean }> {
    const prInput = { owner: repo.owner, repo: repo.repo, pullNumber };
    const adopt = async (mergeCommitSha: string | null | undefined): Promise<{ sha: string; alreadyMerged: boolean }> => ({
      // A provider that reports "merged" without the merge commit leaves the default-branch head as
      // the closest known commit that contains the change.
      sha: mergeCommitSha || (await runtime.vcs.getDefaultBranchSha(repo, token)),
      alreadyMerged: true,
    });

    // An unreadable PR is not proof of anything: fall through to the merge, which the provider refuses
    // for a PR that is already merged.
    const before = await runtime.vcs.getPullRequest(prInput, token).catch(() => null);
    if (before?.merged) return adopt(before.mergeCommitSha);

    try {
      const { sha } = await runtime.vcs.mergePr({ ...prInput, commitTitle, mergeMethod: "squash" }, token);
      return { sha, alreadyMerged: false };
    } catch (err) {
      const after = await runtime.vcs.getPullRequest(prInput, token).catch(() => null);
      if (after?.merged) return adopt(after.mergeCommitSha);
      throw err;
    }
  }

  async decideReview(orgId: string, taskId: string, reviewId: string, input: DecideReviewInput): Promise<TaskRow> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const comment = input.comment.trim();
    if (input.decision === "REJECTED" && !comment) {
      throw new HttpError(400, "A comment is required when marking a review invalid.");
    }
    const { task, review } = await orgDb.query(async (tx) => {
      const t = await requireTask(orgId, taskId, tx, this.deps.bus);
      const r = await this.requireReview(orgId, taskId, reviewId, tx);
      await tx
        .update(reviews)
        .set({ humanDecision: input.decision, humanComment: comment || null, humanDecidedAt: new Date() })
        .where(eq(reviews.id, r.id));
      return { task: t, review: r };
    });
    await this.deps.bus.emit(
      taskId,
      input.decision === "ACCEPTED" ? "REVIEW_ACCEPTED" : "REVIEW_REJECTED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        decision: input.decision,
        comment: comment || null,
      },
      { orgId, projectId: task.projectId },
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async updateReview(orgId: string, taskId: string, reviewId: string, input: UpdateReviewInput): Promise<TaskRow> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const { task, review, patch } = await orgDb.query(async (tx) => {
      const t = await requireTask(orgId, taskId, tx, this.deps.bus);
      const r = await this.requireReview(orgId, taskId, reviewId, tx);
      const nextPatch: Partial<typeof reviews.$inferInsert> = {};
      if (input.verdict !== undefined) nextPatch.verdict = input.verdict as Verdict;
      if (input.findings !== undefined) nextPatch.findings = input.findings as Finding[];
      if (!r.humanEdited) {
        nextPatch.originalVerdict = r.verdict;
        nextPatch.originalFindings = r.findings;
      }
      nextPatch.humanEdited = true;
      await tx.update(reviews).set(nextPatch).where(eq(reviews.id, r.id));
      return { task: t, review: r, patch: nextPatch };
    });
    await this.deps.bus.emit(
      taskId,
      "REVIEW_EDITED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        verdict: patch.verdict ?? review.verdict,
        findingCount: (patch.findings ?? review.findings).length,
      },
      { orgId, projectId: task.projectId },
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  async sendReviewBackToDeveloper(
    orgId: string,
    taskId: string,
    reviewId: string,
    input: SendReviewBackInput,
  ): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");

    const orgDb = this.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
    const runtime = await this.deps.registry.forProject(orgId, preTask.projectId);

    const claimed = await this.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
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
      await this.assertCapacityForResume(tx, task, devStage.kind);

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

    const scope = { orgId, projectId: claimed.prevTask.projectId };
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
        scope,
      );
    }

    await this.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId: claimed.approvalId, decision: "REJECTED", feedback: claimed.approvalFeedback },
      scope,
    );
    await this.deps.bus.emit(
      taskId,
      "REVIEW_SENT_BACK",
      { reviewId: claimed.effective.id, reviewerId: claimed.effective.reviewerId, approvalId: claimed.approvalId },
      scope,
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
    await this.preview.stopPreview(orgId, taskId, "Review sent back to Development").catch(() => undefined);

    await this.withTaskChain(taskId, () =>
      this.dispatchStageOrFail(claimed.updatedTask, runtime, claimed.config),
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.deps.bus));
  }

  private async requireReview(
    _orgId: string,
    taskId: string,
    reviewId: string,
    database: DbExecutor,
  ): Promise<ReviewRow> {
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");
    const [review] = await database
      .select()
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.taskId, taskId)))
      .limit(1);
    if (!review) throw new HttpError(404, "Review not found");
    return review;
  }

  // ---- Reads --------------------------------------------------------------

  /**
   * Board list. Every Task that is still in play is returned; finished history (DONE) is capped at the
   * `MAX_BOARD_TERMINAL_TASKS` most recently updated, so the response and its lookups stay bounded as
   * a project accumulates completed Tasks. The response shape is unchanged.
   */
  async listTasks(orgId: string, projectIdOrSlug?: string): Promise<BoardTask[]> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const loaded = await orgDb.query(async (tx) => {
      let resolvedProjectId: string | undefined;
      if (projectIdOrSlug) {
        const project = await requireProject(orgId, projectIdOrSlug, tx);
        resolvedProjectId = project.id;
      }
      const scopeCond = resolvedProjectId
        ? and(eq(tasks.orgId, orgId), eq(tasks.projectId, resolvedProjectId))
        : eq(tasks.orgId, orgId);

      const [openRows, doneRows] = await Promise.all([
        tx.select().from(tasks).where(and(scopeCond, ne(tasks.stageKind, "DONE"))),
        tx
          .select()
          .from(tasks)
          .where(and(scopeCond, eq(tasks.stageKind, "DONE")))
          .orderBy(desc(tasks.updatedAt))
          .limit(MAX_BOARD_TERMINAL_TASKS),
      ]);
      const taskRows = [...openRows, ...doneRows].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
      return { rows: taskRows, ...(await this.loadBoardActivity(tx, taskRows)) };
    });

    return this.toBoardTasks(loaded.rows, loaded);
  }

  /** Active runs and pending questions / approvals for `taskRows`; only Tasks that can have any are queried. */
  private async loadBoardActivity(
    tx: DbExecutor,
    taskRows: readonly TaskRow[],
  ): Promise<{
    activeAgentRuns: AgentRunRow[];
    activeTestRuns: TestRunRow[];
    pendingQuestions: QuestionRow[];
    pendingApprovals: ApprovalRow[];
  }> {
    const activity = {
      activeAgentRuns: [] as AgentRunRow[],
      activeTestRuns: [] as TestRunRow[],
      pendingQuestions: [] as QuestionRow[],
      pendingApprovals: [] as ApprovalRow[],
    };
    // A Task in TODO or DONE has no live run and nothing pending on its current stage.
    const liveIds = taskRows.filter((t) => t.stageKind !== "TODO" && t.stageKind !== "DONE").map((t) => t.id);
    for (const ids of chunk(liveIds, IN_ARRAY_CHUNK_SIZE)) {
      const [agents, tests, pendingQs, pendingAps] = await Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(and(inArray(agentRuns.taskId, ids), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .orderBy(asc(agentRuns.createdAt)),
        tx
          .select()
          .from(testRuns)
          .where(and(inArray(testRuns.taskId, ids), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
          .orderBy(asc(testRuns.createdAt)),
        tx
          .select()
          .from(questions)
          .where(and(inArray(questions.taskId, ids), eq(questions.status, "PENDING"))),
        tx
          .select()
          .from(approvals)
          .where(and(inArray(approvals.taskId, ids), eq(approvals.status, "PENDING"))),
      ]);
      activity.activeAgentRuns.push(...agents);
      activity.activeTestRuns.push(...tests);
      activity.pendingQuestions.push(...pendingQs);
      activity.pendingApprovals.push(...pendingAps);
    }
    return activity;
  }

  private toBoardTasks(
    rows: readonly TaskRow[],
    activity: {
      activeAgentRuns: readonly AgentRunRow[];
      activeTestRuns: readonly TestRunRow[];
      pendingQuestions: readonly QuestionRow[];
      pendingApprovals: readonly ApprovalRow[];
    },
  ): BoardTask[] {
    // First active run per Task, in the creation order the queries return.
    const agentByTask = new Map<string, AgentRunRow>();
    for (const r of [...activity.activeAgentRuns].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())) {
      if (!agentByTask.has(r.taskId)) agentByTask.set(r.taskId, r);
    }
    const testByTask = new Map<string, TestRunRow>();
    for (const r of [...activity.activeTestRuns].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())) {
      if (!testByTask.has(r.taskId)) testByTask.set(r.taskId, r);
    }
    const { pendingQuestions, pendingApprovals } = activity;

    return rows.map((t) => {
      const activeAgent = agentByTask.get(t.id);
      const activeTest = testByTask.get(t.id);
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

  async boardTask(orgId: string, taskId: string): Promise<BoardTask> {
    const loaded = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const taskRow = await requireTask(orgId, taskId, tx, this.deps.bus);
      return { taskRow, ...(await this.loadBoardActivity(tx, [taskRow])) };
    });
    const [boardTask] = this.toBoardTasks([loaded.taskRow], loaded);
    if (!boardTask) throw new HttpError(404, "Task not found");
    return boardTask;
  }

  async taskDetail(orgId: string, taskId: string): Promise<TaskDetail> {
    const orgDb = this.deps.dbScope.forOrg(orgId);
    const [{ task, runs, commands, chatItems, availableSkills, tests, qs, rvs, aps, deps, arts, evs }, preview] = await Promise.all([
      orgDb.query(async (tx) => {
        const taskRow = await requireTask(orgId, taskId, tx, this.deps.bus);
        const [
          agentRunRows,
          commandRows,
          chatRows,
          sandboxRows,
          testRunRows,
          questionRows,
          reviewRows,
          approvalRows,
          deploymentRows,
          artifactRows,
          eventRows,
        ] = await Promise.all([
          tx.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)).orderBy(asc(agentRuns.createdAt)),
          tx
            .select()
            .from(agentRunCommands)
            .where(eq(agentRunCommands.taskId, taskId))
            .orderBy(asc(agentRunCommands.seq)),
          tx
            .select()
            .from(agentChatItems)
            .where(eq(agentChatItems.taskId, taskId))
            .orderBy(asc(agentChatItems.createdAt), asc(agentChatItems.seq))
            .limit(500),
          tx
            .select({ availableSkills: taskSandboxes.availableSkills })
            .from(taskSandboxes)
            .where(eq(taskSandboxes.taskId, taskId))
            .orderBy(desc(taskSandboxes.startedAt))
            .limit(1),
          tx.select().from(testRuns).where(eq(testRuns.taskId, taskId)).orderBy(asc(testRuns.createdAt)),
          tx.select().from(questions).where(eq(questions.taskId, taskId)).orderBy(asc(questions.createdAt)),
          tx.select().from(reviews).where(eq(reviews.taskId, taskId)).orderBy(asc(reviews.createdAt)),
          tx.select().from(approvals).where(eq(approvals.taskId, taskId)).orderBy(asc(approvals.createdAt)),
          tx.select().from(deployments).where(eq(deployments.taskId, taskId)).orderBy(asc(deployments.createdAt)),
          tx.select().from(artifacts).where(eq(artifacts.taskId, taskId)).orderBy(asc(artifacts.createdAt)),
          tx.select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.createdAt)),
        ]);
        return {
          task: taskRow,
          runs: agentRunRows,
          commands: commandRows,
          chatItems: chatRows,
          availableSkills: sandboxRows[0]?.availableSkills ?? [],
          tests: testRunRows,
          qs: questionRows,
          rvs: reviewRows,
          aps: approvalRows,
          deps: deploymentRows,
          arts: artifactRows,
          evs: eventRows,
        };
      }),
      this.preview.getLatestForTask(orgId, taskId),
    ]);

    return buildTaskDetailDto(task, {
      agentRuns: runs,
      runCommands: commands,
      chatItems,
      availableSkills,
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
    const sysDb = this.deps.dbScope.system();
    const survivesRestart = this.deps.executionPlane.capabilities.survivesApiRestart;
    const interrupted = {
      status: "CANCELLED" as const,
      completedAt: new Date(),
      error: survivesRestart
        ? "API process restarted; worker no longer running"
        : "API process restarted",
    };

    if (!survivesRestart) {
      await sysDb.query(async (tx) => {
        await tx
          .update(agentRuns)
          .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]));
        await tx
          .update(testRuns)
          .set(interrupted)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"]));
      });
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
    const open = await sysDb.query(async (tx) => {
      await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: new Date() })
        .where(and(...unpauseConditions));

      return tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.status, "RUNNING"), notInArray(tasks.stageKind, ["TODO", "DONE"])));
    });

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
    const sysDb = this.deps.dbScope.system();
    const [activeAgents, activeTests] = await sysDb.query((tx) =>
      Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
        tx
          .select()
          .from(testRuns)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
      ]),
    );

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
      await this.deps.dbScope.forOrg(run.orgId).query((tx) =>
        tx
          .update(agentRuns)
          .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
          .where(eq(agentRuns.id, run.id)),
      );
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
      await this.deps.dbScope.forOrg(run.orgId).query((tx) =>
        tx
          .update(testRuns)
          .set(interrupted)
          .where(eq(testRuns.id, run.id)),
      );
    }

    this.adoptedTaskIds = adoptedTaskIds;
  }

  async pollDeployments(): Promise<void> {
    const rows = await this.deps.dbScope
      .system()
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.stageKind, "DEPLOY"), eq(tasks.status, "RUNNING"))),
      );

    for (const task of rows) {
      await this.withTaskChain(task.id, async () => {
        const fresh = await this.deps.dbScope
          .forOrg(task.orgId)
          .query((tx) =>
            tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.orgId, task.orgId), eq(tasks.id, task.id)))
              .limit(1)
              .then((r) => r[0]),
          );
        if (!fresh || fresh.stageKind !== "DEPLOY" || fresh.status !== "RUNNING") return;
        let runtime: ProjectRuntime;
        try {
          runtime = await this.deps.registry.forProject(fresh.orgId, fresh.projectId);
        } catch (err) {
          // Without a runtime nothing can be polled, but the deploy deadline still applies.
          if (Date.now() - fresh.stageEnteredAt.getTime() > TIMEOUTS.DEPLOYMENT) {
            await this.deps.dbScope.forOrg(fresh.orgId).query((tx) =>
              failTask(
                fresh.id,
                `Deployment not live within 15 minutes (project runtime unavailable: ${errorMessage(err)})`,
                tx,
                this.deps.bus,
                { stageId: fresh.stageId, stageVisit: fresh.stageVisit },
              ),
            );
            return;
          }
          throw err;
        }
        const config = parseSnapshotConfig(fresh.configSnapshot) ?? runtime.config;
        await this.evaluateDeployStage(fresh, runtime, config);
      }).catch((err) => {
        console.error(`[workflow] pollDeployments(${task.id}) failed:`, err);
      });
    }
  }

  async pollGitHubChecks(): Promise<void> {
    const rows = await this.deps.dbScope
      .system()
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.stageKind, "GITHUB_CHECKS"), eq(tasks.status, "RUNNING"))),
      );

    for (const task of rows) {
      await this.withTaskChain(task.id, async () => {
        const fresh = await this.deps.dbScope
          .forOrg(task.orgId)
          .query((tx) =>
            tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.orgId, task.orgId), eq(tasks.id, task.id)))
              .limit(1)
              .then((r) => r[0]),
          );
        if (!fresh || fresh.stageKind !== "GITHUB_CHECKS" || fresh.status !== "RUNNING") return;
        const runtime = await this.deps.registry.forProject(fresh.orgId, fresh.projectId);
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
    const sysDb = this.deps.dbScope.system();
    const [liveAgents, liveTests] = await sysDb.query((tx) =>
      Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
        tx
          .select()
          .from(testRuns)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
      ]),
    );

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

    const sweepIntervalMs = Math.min(60_000, this.stalledTaskThresholdMs / 4);
    if (Date.now() - this.lastStalledSweepAt >= sweepIntervalMs) {
      this.lastStalledSweepAt = Date.now();
      await this.failStalledTasks().catch((err) => {
        console.error("[workflow] stalled-task sweep failed:", err);
      });
    }
  }

  /**
   * Repair of last resort for Tasks that are RUNNING with nothing driving them (a step threw or the
   * process died between a committed transition and the next dispatch). A Task is failed as stalled
   * only when, under its advisory lock, it has been RUNNING and untouched for the whole threshold and
   * has no active run, no pending approval or question, no in-flight deployment, and no run that
   * finished within the threshold. FAILED is retryable, so Retry resumes the stage.
   * Returns the ids of the Tasks it failed.
   */
  async failStalledTasks(nowMs: number = Date.now()): Promise<string[]> {
    const cutoff = new Date(nowMs - this.stalledTaskThresholdMs);
    const thresholdMin = Math.max(1, Math.round(this.stalledTaskThresholdMs / 60_000));
    const candidates = await this.deps.dbScope.system().query((tx) =>
      tx
        .select({ id: tasks.id, orgId: tasks.orgId })
        .from(tasks)
        .where(
          and(
            eq(tasks.status, "RUNNING"),
            notInArray(tasks.stageKind, ["TODO", "DONE"]),
            lte(tasks.updatedAt, cutoff),
            lte(tasks.stageEnteredAt, cutoff),
          ),
        ),
    );

    const failedIds: string[] = [];
    for (const candidate of candidates) {
      // This process is in the middle of a step for the Task (the step may be a slow provider call).
      if (this.chains.has(candidate.id)) continue;
      try {
        const failed = await this.deps.dbScope.forOrg(candidate.orgId).transaction(async (tx) => {
          await acquireTaskLock(tx, candidate.id);
          const [task] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, candidate.orgId), eq(tasks.id, candidate.id)))
            .for("update")
            .limit(1);
          if (!task || task.status !== "RUNNING" || task.stageKind === "TODO" || task.stageKind === "DONE") return null;
          if (task.updatedAt > cutoff || task.stageEnteredAt > cutoff) return null;

          const [activeAgent] = await tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(and(eq(agentRuns.taskId, task.id), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
            .limit(1);
          if (activeAgent) return null;
          const [activeTest] = await tx
            .select({ id: testRuns.id })
            .from(testRuns)
            .where(and(eq(testRuns.taskId, task.id), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
            .limit(1);
          if (activeTest) return null;
          const [pendingApproval] = await tx
            .select({ id: approvals.id })
            .from(approvals)
            .where(and(eq(approvals.taskId, task.id), eq(approvals.status, "PENDING")))
            .limit(1);
          if (pendingApproval) return null;
          const [pendingQuestion] = await tx
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.taskId, task.id), eq(questions.status, "PENDING")))
            .limit(1);
          if (pendingQuestion) return null;
          const [inFlightDeployment] = await tx
            .select({ id: deployments.id })
            .from(deployments)
            .where(
              and(
                eq(deployments.taskId, task.id),
                eq(deployments.stageId, task.stageId),
                eq(deployments.stageVisit, task.stageVisit),
                notInArray(deployments.status, ["LIVE", "FAILED", "TIMED_OUT"]),
              ),
            )
            .limit(1);
          if (inFlightDeployment) return null;

          // A run that finished recently may still be having its result processed (PR creation, review
          // settlement) by this or another API instance.
          const [lastAgent] = await tx
            .select({ completedAt: agentRuns.completedAt })
            .from(agentRuns)
            .where(and(eq(agentRuns.taskId, task.id), sql`${agentRuns.completedAt} is not null`))
            .orderBy(desc(agentRuns.completedAt))
            .limit(1);
          if (lastAgent?.completedAt && lastAgent.completedAt > cutoff) return null;
          const [lastTest] = await tx
            .select({ completedAt: testRuns.completedAt })
            .from(testRuns)
            .where(and(eq(testRuns.taskId, task.id), sql`${testRuns.completedAt} is not null`))
            .orderBy(desc(testRuns.completedAt))
            .limit(1);
          if (lastTest?.completedAt && lastTest.completedAt > cutoff) return null;

          const error = `Task stalled: it was RUNNING in stage "${task.stageId}" for more than ${thresholdMin} minute(s) with no active run, pending approval or question, or in-flight deployment. Retry to resume the stage.`;
          const [updated] = await tx
            .update(tasks)
            .set({ status: "FAILED", error, updatedAt: new Date() })
            .where(
              and(
                eq(tasks.id, task.id),
                eq(tasks.status, "RUNNING"),
                eq(tasks.stageId, task.stageId),
                eq(tasks.stageVisit, task.stageVisit),
              ),
            )
            .returning();
          return updated ? { prev: task, error } : null;
        });
        if (failed) {
          // Emitted after commit: the events FK would otherwise wait on the row lock held above.
          console.error(`[workflow] task ${candidate.id} failed as stalled in stage ${failed.prev.stageId}`);
          await this.emitTaskFailedEvents(failed.prev, failed.error);
          failedIds.push(candidate.id);
        }
      } catch (err) {
        console.error(`[workflow] stalled-task check for ${candidate.id} failed:`, err);
      }
    }
    return failedIds;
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

import { and, asc, desc, eq, ne, notInArray, sql } from "drizzle-orm";
import {
  ProjectConfigV3Schema,
  RepoSnapshotSchema,
  RunKindSchema,
  TaskStageKindSchema,
  type AgentChatItemDto,
  type AgentRunCommandDto,
  type AgentRunDto,
  type AgentSkillDto,
  type ApprovalDto,
  type ArtifactDto,
  type DeploymentDto,
  type DeployProvider,
  type EventDto,
  type EventType,
  type ProjectConfigV3,
  type QuestionDto,
  type RepoSnapshotEntry,
  type ReviewDto,
  type RunKind,
  type RunStatus,
  type SecretMeta,
  type TaskDetail,
  type TaskPreviewDto,
  type TaskStageKind,
  type TaskStatus,
  type TaskSummary,
  type TestRunDto,
  type TokenUsage,
  EventTypeSchema,
  DeployProviderSchema,
} from "@sdlc-ai/shared";
import type { Db } from "../db/index.js";
import { syncTaskPrimaryRepo, touchesLegacyRepoFields } from "../db/repos.js";
import {
  agentRuns,
  approvals,
  artifacts,
  deployments,
  events,
  orgSecrets,
  projectSecrets,
  projects,
  questions,
  reviews,
  tasks,
  testRuns,
  type AgentChatItemRow,
  type AgentRunCommandRow,
  type AgentRunRow,
  type ApprovalRow,
  type ArtifactRow,
  type DeploymentRow,
  type EventRow,
  type ProjectRow,
  type QuestionRow,
  type ReviewRow,
  type TaskRow,
  type TestRunRow,
} from "../db/schema.js";
import type { DbExecutor } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import type { EventBus } from "../events/bus.js";
import { classifyPricingTier, computeCostUsd, getCachedModelPricing } from "../integrations/opencode-models.js";

export type { DbExecutor };

export async function acquireTaskLock(tx: Pick<Db, "execute">, taskId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${taskId}))`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function findProject(
  orgId: string,
  idOrSlug: string,
  database: DbExecutor,
): Promise<ProjectRow | null> {
  const [project] = await database
    .select()
    .from(projects)
    .where(and(eq(projects.orgId, orgId), isUuid(idOrSlug) ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug)))
    .limit(1);
  return project ?? null;
}

export async function requireProject(
  orgId: string,
  idOrSlug: string,
  database: DbExecutor,
): Promise<ProjectRow> {
  const project = await findProject(orgId, idOrSlug, database);
  if (!project) throw new HttpError(404, `Project not found: ${idOrSlug}`);
  return project;
}

export async function listProjects(orgId: string, database: DbExecutor): Promise<ProjectRow[]> {
  return database
    .select()
    .from(projects)
    .where(eq(projects.orgId, orgId))
    .orderBy(sql`${projects.archivedAt} is not null`, asc(projects.createdAt));
}

export async function listProjectSecretsMeta(
  orgId: string,
  projectId: string,
  database: DbExecutor,
): Promise<SecretMeta[]> {
  const rows = await database
    .select({
      name: projectSecrets.name,
      hint: projectSecrets.hint,
      updatedAt: projectSecrets.updatedAt,
    })
    .from(projectSecrets)
    .where(and(eq(projectSecrets.orgId, orgId), eq(projectSecrets.projectId, projectId)))
    .orderBy(asc(projectSecrets.name));
  return rows.map((r) => ({ name: r.name, hint: r.hint, updatedAt: r.updatedAt.toISOString() }));
}

export async function listOrgSecretsMeta(orgId: string, database: DbExecutor): Promise<SecretMeta[]> {
  const rows = await database
    .select({
      name: orgSecrets.name,
      hint: orgSecrets.hint,
      updatedAt: orgSecrets.updatedAt,
    })
    .from(orgSecrets)
    .where(eq(orgSecrets.orgId, orgId))
    .orderBy(asc(orgSecrets.name));
  return rows.map((r) => ({ name: r.name, hint: r.hint, updatedAt: r.updatedAt.toISOString() }));
}

export async function getTask(
  orgId: string,
  id: string,
  database: DbExecutor,
  eventBus: EventBus,
): Promise<TaskRow | null> {
  if (!isUuid(id)) return null;
  const [task] = await database
    .select()
    .from(tasks)
    .where(and(eq(tasks.orgId, orgId), eq(tasks.id, id)))
    .limit(1);
  if (task) eventBus.bindTaskScope(task.id, task.orgId, task.projectId);
  return task ?? null;
}

export async function requireTask(
  orgId: string,
  id: string,
  database: DbExecutor,
  eventBus: EventBus,
): Promise<TaskRow> {
  const task = await getTask(orgId, id, database, eventBus);
  if (!task) throw new HttpError(404, "Task not found");
  return task;
}

export async function updateTask(
  id: string,
  values: Partial<typeof tasks.$inferInsert>,
  database: DbExecutor,
): Promise<TaskRow> {
  const [row] = await database
    .update(tasks)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  if (!row) throw new HttpError(404, "Task not found");
  if (touchesLegacyRepoFields(values)) {
    await syncTaskPrimaryRepo(database, row);
  }
  return row;
}

/**
 * Dual-write helper for raw `tx.update(tasks)` / `tx.insert(tasks)` statements that write the legacy
 * branch / PR / merged-SHA columns: awaits the statement, then mirrors each returned row onto its
 * primary-repo `task_repos` row.
 */
export async function syncTaskReposAfter(database: DbExecutor, pending: PromiseLike<TaskRow[]>): Promise<TaskRow[]> {
  const rows = await pending;
  for (const row of rows) {
    await syncTaskPrimaryRepo(database, row);
  }
  return rows;
}

export async function setStatus(
  task: TaskRow,
  status: TaskStatus,
  payload: Record<string, unknown>,
  database: DbExecutor,
  eventBus: EventBus,
): Promise<TaskRow> {
  if (task.status === status) return task;
  const now = new Date();
  const [row] = await database
    .update(tasks)
    .set({ status, updatedAt: now })
    .where(
      and(
        eq(tasks.orgId, task.orgId),
        eq(tasks.id, task.id),
        eq(tasks.stageId, task.stageId),
        eq(tasks.stageVisit, task.stageVisit),
        eq(tasks.status, task.status),
      ),
    )
    .returning();
  if (!row) {
    return (await getTask(task.orgId, task.id, database, eventBus)) ?? task;
  }
  await eventBus.emit(
    task.id,
    "TASK_STATUS_CHANGED",
    {
      status,
      from: task.status,
      to: status,
      stageId: task.stageId,
      stageKind: task.stageKind,
      stageVisit: task.stageVisit,
      ...payload,
    },
    { orgId: task.orgId, projectId: task.projectId },
  );
  return row;
}

/**
 * Atomically transitions `task` to `to` inside an existing transaction `tx`.
 * Does NOT emit events — callers MUST call `emitStageTransitionEvents` AFTER `tx` commits
 * to avoid FK self-deadlocks on `events.task_id -> tasks.id` and phantom events on rollback.
 */
export async function transitionStageInTx(
  task: TaskRow,
  to: { stageId: string; stageKind: TaskStageKind; stageVisit: number; status: TaskStatus },
  extraPatch: Partial<typeof tasks.$inferInsert> = {},
  tx: DbExecutor,
  options?: { allowFromFailed?: boolean },
): Promise<TaskRow | null> {
  const now = new Date();
  const statusCond = options?.allowFromFailed
    ? eq(tasks.status, "FAILED")
    : notInArray(tasks.status, ["FAILED", "COMPLETED"]);

  const [row] = await tx
    .update(tasks)
    .set({
      stageId: to.stageId,
      stageKind: to.stageKind,
      stageVisit: to.stageVisit,
      status: to.status,
      stageEnteredAt: now,
      error: null,
      ...extraPatch,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.stageId, task.stageId),
        eq(tasks.stageVisit, task.stageVisit),
        statusCond,
      ),
    )
    .returning();

  if (row && touchesLegacyRepoFields(extraPatch)) {
    await syncTaskPrimaryRepo(tx, row);
  }
  return row ?? null;
}

export async function transitionStageIfCurrent(
  task: TaskRow,
  to: { stageId: string; stageKind: TaskStageKind; stageVisit: number; status: TaskStatus },
  extraPatch: Partial<typeof tasks.$inferInsert>,
  database: DbExecutor,
  eventBus: EventBus,
  options?: { allowFromFailed?: boolean; emitEvents?: boolean },
): Promise<TaskRow | null> {
  const row = await transitionStageInTx(task, to, extraPatch, database, options);
  if (!row) return null;

  if (options?.emitEvents !== false) {
    await emitStageTransitionEvents(task, to, eventBus);
  }
  return row;
}

export async function emitStageTransitionEvents(
  fromTask: Pick<TaskRow, "id" | "orgId" | "projectId" | "stageId" | "stageKind">,
  to: { stageId: string; stageKind: TaskStageKind; stageVisit: number; status: TaskStatus },
  eventBus: EventBus,
): Promise<void> {
  const scope = { orgId: fromTask.orgId, projectId: fromTask.projectId };
  await eventBus.emit(
    fromTask.id,
    "TASK_STAGE_CHANGED",
    {
      fromStageId: fromTask.stageId,
      fromStageKind: TaskStageKindSchema.parse(fromTask.stageKind),
      toStageId: to.stageId,
      toStageKind: to.stageKind,
      stageVisit: to.stageVisit,
      status: to.status,
    },
    scope,
  );
  if (to.stageKind !== "TODO" && to.stageKind !== "DONE") {
    await eventBus.emit(
      fromTask.id,
      "STAGE_ENTERED",
      {
        stageId: to.stageId,
        stageKind: to.stageKind,
        stageVisit: to.stageVisit,
      },
      scope,
    );
  }
}

export async function transitionStage(
  task: TaskRow,
  to: { stageId: string; stageKind: TaskStageKind; stageVisit: number; status: TaskStatus },
  extraPatch: Partial<typeof tasks.$inferInsert>,
  database: DbExecutor,
  eventBus: EventBus,
): Promise<TaskRow> {
  const row = await transitionStageIfCurrent(task, to, extraPatch, database, eventBus, {
    allowFromFailed: task.status === "FAILED",
  });
  if (!row) {
    throw new HttpError(409, `Task "${task.id}" already moved out of ${task.stageId} (${task.status})`);
  }
  return row;
}

export async function failTask(
  taskId: string,
  error: string,
  database: DbExecutor,
  eventBus: EventBus,
  expected?: { stageId: string; stageVisit: number },
): Promise<TaskRow | null> {
  if (!isUuid(taskId)) return null;
  const now = new Date();
  const conditions = [eq(tasks.id, taskId), notInArray(tasks.status, ["FAILED", "COMPLETED"])];
  if (expected) {
    conditions.push(eq(tasks.stageId, expected.stageId), eq(tasks.stageVisit, expected.stageVisit));
  }
  const [prev] = await database.select().from(tasks).where(and(...conditions)).limit(1);
  if (!prev) return null;

  const [updated] = await database
    .update(tasks)
    .set({ status: "FAILED", error, updatedAt: now })
    .where(and(...conditions, eq(tasks.stageId, prev.stageId), eq(tasks.stageVisit, prev.stageVisit)))
    .returning();
  if (!updated) return null;

  const scope = { orgId: updated.orgId, projectId: updated.projectId };
  eventBus.bindTaskScope(updated.id, updated.orgId, updated.projectId);
  await eventBus.emit(
    taskId,
    "TASK_STATUS_CHANGED",
    {
      status: "FAILED",
      from: prev.status,
      to: "FAILED",
      stageId: prev.stageId,
      stageKind: prev.stageKind,
      stageVisit: prev.stageVisit,
    },
    scope,
  );
  await eventBus.emit(
    taskId,
    "TASK_FAILED",
    {
      stageId: prev.stageId,
      stageKind: prev.stageKind,
      stageVisit: prev.stageVisit,
      error,
    },
    scope,
  );
  return updated;
}

export const isActiveRun = (status: RunStatus): boolean =>
  status === "QUEUED" || status === "RUNNING" || status === "PAUSED";
export const isFailedRun = (status: RunStatus): boolean => status === "FAILED" || status === "TIMED_OUT";

/** Next 1-based attempt number, counting CANCELLED runs so restarts never reuse "attempt 1". */
export async function nextTestAttempt(taskId: string, database: DbExecutor): Promise<number> {
  const [row] = await database
    .select({ attempt: testRuns.attempt })
    .from(testRuns)
    .where(eq(testRuns.taskId, taskId))
    .orderBy(desc(testRuns.attempt))
    .limit(1);
  return (row?.attempt ?? 0) + 1;
}

/** Next 1-based attempt number for an agent kind, counting CANCELLED runs. */
export async function nextAgentAttempt(
  taskId: string,
  agent: RunKind,
  database: DbExecutor,
): Promise<number> {
  const [row] = await database
    .select({ attempt: agentRuns.attempt })
    .from(agentRuns)
    .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.agent, agent)))
    .orderBy(desc(agentRuns.attempt))
    .limit(1);
  return (row?.attempt ?? 0) + 1;
}

/** Computes the next 1-based `stageVisit` for `(taskId, stageId)` across all stage-scoped tables. */
export async function nextStageVisit(
  taskId: string,
  stageId: string,
  database: DbExecutor,
): Promise<number> {
  const [aRow, tRow, apRow, qRow, dRow] = await Promise.all([
    database
      .select({ v: agentRuns.stageVisit })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.stageId, stageId)))
      .orderBy(desc(agentRuns.stageVisit))
      .limit(1),
    database
      .select({ v: testRuns.stageVisit })
      .from(testRuns)
      .where(and(eq(testRuns.taskId, taskId), eq(testRuns.stageId, stageId)))
      .orderBy(desc(testRuns.stageVisit))
      .limit(1),
    database
      .select({ v: approvals.stageVisit })
      .from(approvals)
      .where(and(eq(approvals.taskId, taskId), eq(approvals.stageId, stageId)))
      .orderBy(desc(approvals.stageVisit))
      .limit(1),
    database
      .select({ v: questions.stageVisit })
      .from(questions)
      .where(and(eq(questions.taskId, taskId), eq(questions.stageId, stageId)))
      .orderBy(desc(questions.stageVisit))
      .limit(1),
    database
      .select({ v: deployments.stageVisit })
      .from(deployments)
      .where(and(eq(deployments.taskId, taskId), eq(deployments.stageId, stageId)))
      .orderBy(desc(deployments.stageVisit))
      .limit(1),
  ]);
  const maxVisit = Math.max(
    aRow[0]?.v ?? 0,
    tRow[0]?.v ?? 0,
    apRow[0]?.v ?? 0,
    qRow[0]?.v ?? 0,
    dRow[0]?.v ?? 0,
  );
  return maxVisit + 1;
}

/**
 * Queries `reviews` belonging to the task's latest `AGENT_REVIEW` `(stageId, stageVisit)`.
 * Fixes the v2 `reviewsSince(task.stageEnteredAt)` bug where entering `HUMAN_REVIEW`
 * pushed `stageEnteredAt` past the `AGENT_REVIEW` reviews' `createdAt`.
 */
export async function reviewsForLatestReviewCycle(
  taskId: string,
  database: DbExecutor,
): Promise<ReviewRow[]> {
  const [latestReviewerRun] = await database
    .select({
      stageId: agentRuns.stageId,
      stageVisit: agentRuns.stageVisit,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.agent, "REVIEWER"), ne(agentRuns.status, "CANCELLED")))
    .orderBy(desc(agentRuns.createdAt))
    .limit(1);

  if (latestReviewerRun) {
    return database
      .select()
      .from(reviews)
      .where(
        and(
          eq(reviews.taskId, taskId),
          eq(reviews.stageId, latestReviewerRun.stageId),
          eq(reviews.stageVisit, latestReviewerRun.stageVisit),
        ),
      )
      .orderBy(asc(reviews.createdAt));
  }

  const [latestReview] = await database
    .select({
      stageId: reviews.stageId,
      stageVisit: reviews.stageVisit,
    })
    .from(reviews)
    .where(eq(reviews.taskId, taskId))
    .orderBy(desc(reviews.createdAt))
    .limit(1);

  if (!latestReview) return [];

  return database
    .select()
    .from(reviews)
    .where(
      and(
        eq(reviews.taskId, taskId),
        eq(reviews.stageId, latestReview.stageId),
        eq(reviews.stageVisit, latestReview.stageVisit),
      ),
    )
    .orderBy(asc(reviews.createdAt));
}

export function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task"
  );
}

export function tail(text: string, max: number): string {
  return text.length > max ? `…(truncated)…\n${text.slice(-max)}` : text;
}

// ---- DTO Mappers ------------------------------------------------------------

export function toTaskSummary(row: TaskRow): TaskSummary {
  return {
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId,
    title: row.title,
    description: row.description,
    stageId: row.stageId,
    stageKind: TaskStageKindSchema.parse(row.stageKind),
    stageVisit: row.stageVisit,
    status: row.status,
    rejectCounts: row.rejectCounts ?? {},
    plan: row.plan,
    issueNumber: row.issueNumber,
    issueUrl: row.issueUrl,
    branchName: row.branchName,
    pullRequestNumber: row.pullRequestNumber,
    pullRequestUrl: row.pullRequestUrl,
    mergedCommitSha: row.mergedCommitSha,
    pendingFeedback: row.pendingFeedback,
    error: row.error,
    configHash: row.configHash,
    stageEnteredAt: row.stageEnteredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function reconcileAgentRunUsage(
  row: Pick<
    AgentRunRow,
    | "model"
    | "inputTokens"
    | "outputTokens"
    | "reasoningTokens"
    | "cacheReadTokens"
    | "cacheWriteTokens"
    | "proxyInputTokens"
    | "proxyOutputTokens"
    | "proxyReasoningTokens"
    | "proxyCacheReadTokens"
    | "proxyCacheWriteTokens"
    | "costUsd"
    | "pricingTier"
  >,
): TokenUsage {
  const inputTokens = Math.max(row.inputTokens, row.proxyInputTokens);
  const outputTokens = Math.max(row.outputTokens, row.proxyOutputTokens);
  const reasoningTokens = Math.max(row.reasoningTokens, row.proxyReasoningTokens);
  const cacheReadTokens = Math.max(row.cacheReadTokens, row.proxyCacheReadTokens);
  const cacheWriteTokens = Math.max(row.cacheWriteTokens, row.proxyCacheWriteTokens);
  const pricingTier = row.pricingTier ?? classifyPricingTier(row.model);
  const computedCost = computeCostUsd(
    { inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens },
    getCachedModelPricing(row.model),
    pricingTier,
  );
  const costUsd = pricingTier === "free" ? 0 : pricingTier === "go" ? null : (computedCost ?? row.costUsd ?? null);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    pricingTier,
  };
}

export function toAgentRunDto(row: AgentRunRow): AgentRunDto {
  const usage = reconcileAgentRunUsage(row);
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    agent: RunKindSchema.parse(row.agent),
    reviewerId: row.reviewerId,
    componentId: row.componentId,
    status: row.status,
    controlState: row.controlState,
    pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
    totalPausedMs: row.totalPausedMs,
    attempt: row.attempt,
    opencodeSessionId: row.opencodeSessionId,
    model: row.model,
    executionRef: row.executionRef,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    costUsd: usage.costUsd,
    pricingTier: usage.pricingTier,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    exitCode: row.exitCode,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toAgentRunCommandDto(row: AgentRunCommandRow): AgentRunCommandDto {
  return {
    id: row.id,
    agentRunId: row.agentRunId,
    taskId: row.taskId,
    seq: row.seq,
    kind: row.kind,
    message: row.message,
    delivery: row.delivery ?? null,
    skillName: row.skillName ?? null,
    skillKind: row.skillKind ?? null,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    ackedAt: row.ackedAt ? row.ackedAt.toISOString() : null,
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
  };
}

export function toAgentChatItemDto(row: AgentChatItemRow): AgentChatItemDto {
  return {
    id: row.id,
    taskId: row.taskId,
    agentRunId: row.agentRunId,
    seq: row.seq,
    itemKey: row.itemKey ?? null,
    kind: row.kind,
    role: row.role,
    text: row.text,
    toolName: row.toolName ?? null,
    toolStatus: row.toolStatus ?? null,
    toolInput: row.toolInput ?? null,
    toolOutput: row.toolOutput ?? null,
    durationMs: row.durationMs ?? null,
    delivery: row.delivery ?? null,
    skillName: row.skillName ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toTestRunDto(row: TestRunRow): TestRunDto {
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    componentId: row.componentId,
    command: row.command,
    status: row.status,
    attempt: row.attempt,
    executionRef: row.executionRef,
    exitCode: row.exitCode,
    passed: row.passed,
    failed: row.failed,
    skipped: row.skipped,
    durationMs: row.durationMs,
    summaryMarkdown: row.summaryMarkdown,
    error: row.error,
    coverageChecked: row.coverageChecked,
    generatedSpecPath: row.generatedSpecPath,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toQuestionDto(row: QuestionRow): QuestionDto {
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    agentRunId: row.agentRunId,
    text: row.text,
    options: row.options,
    status: row.status,
    answer: row.answer,
    createdAt: row.createdAt.toISOString(),
    answeredAt: row.answeredAt ? row.answeredAt.toISOString() : null,
  };
}

export function toReviewDto(row: ReviewRow): ReviewDto {
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    agentRunId: row.agentRunId,
    reviewerId: row.reviewerId,
    verdict: row.verdict,
    findings: row.findings,
    humanDecision: row.humanDecision,
    humanComment: row.humanComment,
    humanDecidedAt: row.humanDecidedAt ? row.humanDecidedAt.toISOString() : null,
    humanEdited: row.humanEdited,
    originalVerdict: row.originalVerdict,
    originalFindings: row.originalFindings,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toApprovalDto(row: ApprovalRow): ApprovalDto {
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    status: row.status,
    feedback: row.feedback,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

export function toDeploymentDto(row: DeploymentRow): DeploymentDto {
  const provider: DeployProvider = DeployProviderSchema.parse(row.provider);
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    stageVisit: row.stageVisit,
    targetId: row.targetId,
    componentId: row.componentId,
    provider,
    commitSha: row.commitSha,
    providerRef: row.providerRef,
    status: row.status,
    url: row.url,
    error: row.error,
    lastPolledAt: row.lastPolledAt ? row.lastPolledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toArtifactDto(row: ArtifactRow): ArtifactDto {
  return {
    id: row.id,
    taskId: row.taskId,
    stageId: row.stageId,
    agentRunId: row.agentRunId,
    testRunId: row.testRunId,
    type: row.type,
    name: row.name,
    storageKey: row.storageKey,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toEventDto(row: EventRow): EventDto {
  const type: EventType = EventTypeSchema.parse(row.type);
  return {
    id: row.id,
    taskId: row.taskId,
    type,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
  };
}

export function parseSnapshotConfig(raw: ProjectConfigV3 | null): ProjectConfigV3 | null {
  if (!raw) return null;
  const parsed = ProjectConfigV3Schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Reads the repo set frozen on a Task at Start; null for Tasks started before snapshots existed. */
export function parseRepoSnapshot(raw: RepoSnapshotEntry[] | null): RepoSnapshotEntry[] | null {
  if (!raw) return null;
  const parsed = RepoSnapshotSchema.safeParse(raw);
  return parsed.success && parsed.data.length > 0 ? parsed.data : null;
}

export function buildTaskDetailDto(
  task: TaskRow,
  relations: {
    agentRuns: AgentRunRow[];
    runCommands?: AgentRunCommandRow[];
    chatItems?: AgentChatItemRow[];
    availableSkills?: AgentSkillDto[];
    testRuns: TestRunRow[];
    questions: QuestionRow[];
    reviews: ReviewRow[];
    approvals: ApprovalRow[];
    deployments: DeploymentRow[];
    preview?: TaskPreviewDto | null;
    artifacts: ArtifactRow[];
    events: EventRow[];
  },
): TaskDetail {
  return {
    ...toTaskSummary(task),
    configSnapshot: parseSnapshotConfig(task.configSnapshot),
    agentRuns: relations.agentRuns.map(toAgentRunDto),
    runCommands: (relations.runCommands ?? []).map(toAgentRunCommandDto),
    chatItems: (relations.chatItems ?? []).map(toAgentChatItemDto),
    availableSkills: relations.availableSkills ?? [],
    testRuns: relations.testRuns.map(toTestRunDto),
    questions: relations.questions.map(toQuestionDto),
    reviews: relations.reviews.map(toReviewDto),
    approvals: relations.approvals.map(toApprovalDto),
    deployments: relations.deployments.map(toDeploymentDto),
    preview: relations.preview ?? null,
    artifacts: relations.artifacts.map(toArtifactDto),
    events: relations.events.map(toEventDto),
  };
}

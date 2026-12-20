import {
  AgentRunStartedPayloadSchema,
  ApprovalDecidedPayloadSchema,
  DeploymentStatusSchema,
  PRCommentPostedPayloadSchema,
  TaskStageChangedPayloadSchema,
  TaskStageKindSchema,
  TaskStatusChangedPayloadSchema,
  VerifyCoverageDecidedPayloadSchema,
  type AgentChatItemDto,
  type AgentRunDto,
  type ApprovalDto,
  type ArtifactDto,
  type EventDto,
  type ProjectConfigV3,
  type ReviewDto,
  type RunKind,
  type StageConfig,
  type SseMessage,
  type TaskDetail,
  type TaskStageKind,
  type TestRunDto,
} from "@sdlc-ai/shared";
import { safeSameOriginPath } from "./safe-url";
import { z } from "zod";

// ---- Stage helpers & timeline ---------------------------------------------

export type TimelineState = "done" | "current" | "upcoming";

export interface TimelineEntry {
  id: string;
  name: string;
  kind: TaskStageKind;
  archived: boolean;
  state: TimelineState;
  /** When the Task most recently entered this Stage, if it ever has. */
  enteredAt: string | null;
  /** How many times the Task entered this Stage; more than once means a Reject loop. */
  visits: number;
}

export function resolveStageConfig(
  task: Pick<TaskDetail, "stageId" | "configSnapshot">,
  fallbackConfig?: ProjectConfigV3 | null,
): StageConfig | undefined {
  const cfg = task.configSnapshot ?? fallbackConfig;
  return cfg?.pipeline.find((stage) => stage.id === task.stageId);
}

export function resolveStageName(
  stageId: string,
  stageKind: TaskStageKind,
  config?: ProjectConfigV3 | null,
): string {
  if (stageId === "TODO" || stageKind === "TODO") return "To Do";
  if (stageId === "DONE" || stageKind === "DONE") return "Done";
  return config?.pipeline.find((s) => s.id === stageId)?.name ?? stageId;
}

export function buildTimeline(
  task: Pick<TaskDetail, "stageId" | "stageKind" | "status" | "events" | "createdAt" | "configSnapshot">,
  fallbackConfig?: ProjectConfigV3 | null,
): TimelineEntry[] {
  const effectiveConfig = task.configSnapshot ?? fallbackConfig ?? null;
  const pipelineStages = effectiveConfig?.pipeline ?? [];

  const steps: Array<{ id: string; name: string; kind: TaskStageKind; archived: boolean }> = [
    { id: "TODO", name: "To Do", kind: "TODO", archived: false },
    ...pipelineStages.map((stage) => ({
      id: stage.id,
      name: stage.name,
      kind: stage.kind,
      archived: false,
    })),
  ];

  const isKnown =
    task.stageId === "TODO" ||
    task.stageId === "DONE" ||
    pipelineStages.some((stage) => stage.id === task.stageId);

  if (!isKnown) {
    steps.push({
      id: task.stageId,
      name: task.stageId,
      kind: task.stageKind,
      archived: true,
    });
  }

  steps.push({ id: "DONE", name: "Done", kind: "DONE", archived: false });

  const entered = new Map<string, { at: string; visits: number }>();
  entered.set("TODO", { at: task.createdAt, visits: 1 });

  const sortedEvents = [...task.events].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const event of sortedEvents) {
    if (event.type !== "TASK_STAGE_CHANGED") continue;
    const parsed = TaskStageChangedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) continue;
    const previous = entered.get(parsed.data.toStageId);
    entered.set(parsed.data.toStageId, {
      at: event.createdAt,
      visits: (previous?.visits ?? 0) + 1,
    });
  }

  const currentIndex = steps.findIndex((step) => step.id === task.stageId);
  const completed = task.stageKind === "DONE" && task.status === "COMPLETED";

  return steps.map((step, index) => {
    const info = entered.get(step.id);
    const visits = info?.visits ?? 0;
    const enteredAt = info?.at ?? null;
    const isPrior = currentIndex !== -1 && index < currentIndex;
    const state: TimelineState = completed
      ? "done"
      : index === currentIndex
        ? "current"
        : isPrior
          ? isKnown || visits > 0 || enteredAt !== null
            ? "done"
            : "upcoming"
          : "upcoming";
    return {
      ...step,
      state,
      enteredAt,
      visits,
    };
  });
}

// ---- Reviews (latest cycle scoped) ----------------------------------------

export interface ReviewCycleScope {
  stageId: string | null;
  stageVisit: number;
  reviews: ReviewDto[];
}

/**
 * Extracts reviews belonging to the latest review cycle. If the task is
 * currently inside an `AGENT_REVIEW` stage, scopes to `(task.stageId, task.stageVisit)`.
 * Otherwise scopes to the `(stageId, stageVisit)` of the most recent review.
 */
export function reviewsForLatestReviewCycle(
  task: Pick<TaskDetail, "stageId" | "stageKind" | "stageVisit" | "reviews">,
): ReviewCycleScope {
  if (task.stageKind === "AGENT_REVIEW") {
    const inCycle = dedupeLatestByReviewer(
      task.reviews.filter((r) => r.stageId === task.stageId && r.stageVisit === task.stageVisit),
    );
    return { stageId: task.stageId, stageVisit: task.stageVisit, reviews: inCycle };
  }

  if (task.reviews.length === 0) {
    return { stageId: null, stageVisit: 0, reviews: [] };
  }

  const sorted = [...task.reviews].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const newest = sorted[0]!;
  const inCycle = dedupeLatestByReviewer(
    task.reviews.filter((r) => r.stageId === newest.stageId && r.stageVisit === newest.stageVisit),
  );
  return { stageId: newest.stageId, stageVisit: newest.stageVisit, reviews: inCycle };
}

function dedupeLatestByReviewer(reviews: readonly ReviewDto[]): ReviewDto[] {
  const byReviewer = new Map<string, ReviewDto>();
  for (const review of [...reviews].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    byReviewer.set(review.reviewerId, review);
  }
  return [...byReviewer.values()];
}

export interface ReviewSummary {
  completed: number;
  total: number;
  passed: number;
  rejected: number;
  allPassed: boolean;
  anyRejected: boolean;
  findings: number;
  /** Findings at HIGH or CRITICAL. */
  serious: number;
  cycleStageId: string | null;
  cycleStageVisit: number;
  expectedReviewerIds: string[];
  cycleReviews: ReviewDto[];
}

export function summarizeReviews(
  task: Pick<TaskDetail, "stageId" | "stageKind" | "stageVisit" | "reviews" | "agentRuns" | "configSnapshot">,
  fallbackConfig?: ProjectConfigV3 | null,
): ReviewSummary {
  const effectiveConfig = task.configSnapshot ?? fallbackConfig ?? null;
  const cycle = reviewsForLatestReviewCycle(task);

  const stageConfig =
    (cycle.stageId
      ? effectiveConfig?.pipeline.find((s) => s.id === cycle.stageId && s.kind === "AGENT_REVIEW")
      : undefined) ??
    effectiveConfig?.pipeline.find((s) => s.kind === "AGENT_REVIEW");

  const configuredOrder = stageConfig?.kind === "AGENT_REVIEW" ? stageConfig.reviewerIds : [];

  const cycleRuns =
    cycle.stageId !== null
      ? task.agentRuns.filter(
          (r) =>
            r.agent === "REVIEWER" &&
            r.stageId === cycle.stageId &&
            r.stageVisit === cycle.stageVisit &&
            r.reviewerId !== null,
        )
      : [];

  const runReviewerIds = [...new Set(cycleRuns.map((r) => r.reviewerId).filter((id): id is string => Boolean(id)))];
  const reviewReviewerIds = cycle.reviews.map((r) => r.reviewerId);

  const expectedSet = new Set<string>(
    runReviewerIds.length > 0 ? runReviewerIds : configuredOrder,
  );
  for (const id of reviewReviewerIds) expectedSet.add(id);

  // Preserve configured ordering first, then any extra reviewer IDs.
  const expectedReviewerIds = [
    ...configuredOrder.filter((id) => expectedSet.has(id)),
    ...[...expectedSet].filter((id) => !configuredOrder.includes(id)),
  ];

  const total = expectedReviewerIds.length;
  const completed = cycle.reviews.length;
  const passed = cycle.reviews.filter((r) => r.verdict === "PASS").length;
  const rejected = cycle.reviews.filter((r) => r.verdict === "REJECT").length;
  const allFindings = cycle.reviews.flatMap((r) => r.findings);

  return {
    completed,
    total,
    passed,
    rejected,
    allPassed: total > 0 ? completed === total && rejected === 0 && passed === total : completed > 0 && rejected === 0,
    anyRejected: rejected > 0,
    findings: allFindings.length,
    serious: allFindings.filter((f) => f.severity === "HIGH" || f.severity === "CRITICAL").length,
    cycleStageId: cycle.stageId,
    cycleStageVisit: cycle.stageVisit,
    expectedReviewerIds,
    cycleReviews: cycle.reviews,
  };
}

// ---- Runs -----------------------------------------------------------------

export type Run = { kind: "agent"; run: AgentRunDto } | { kind: "test"; run: TestRunDto };

const isLive = (status: AgentRunDto["status"]) =>
  status === "QUEUED" || status === "RUNNING" || status === "PAUSED";

/** Every Agent Run and Test Run, newest first. */
export function allRuns(task: Pick<TaskDetail, "agentRuns" | "testRuns">): Run[] {
  const runs: Run[] = [
    ...task.agentRuns.map((run): Run => ({ kind: "agent", run })),
    ...task.testRuns.map((run): Run => ({ kind: "test", run })),
  ];
  return runs.sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt));
}

/** The Agent Runs or Test Run active right now, oldest first (Reviewers run in parallel). */
export function activeRuns(task: Pick<TaskDetail, "agentRuns" | "testRuns">): Run[] {
  return allRuns(task)
    .filter((r) => isLive(r.run.status))
    .reverse();
}

/** The most recent run, live or finished. */
export function latestRun(task: Pick<TaskDetail, "agentRuns" | "testRuns">): Run | null {
  return allRuns(task)[0] ?? null;
}

export function logArtifactFor(task: Pick<TaskDetail, "artifacts">, run: Run): ArtifactDto | null {
  return (
    task.artifacts.find(
      (a) => a.type === "LOG" && (run.kind === "agent" ? a.agentRunId === run.run.id : a.testRunId === run.run.id),
    ) ?? null
  );
}

export function artifactsForTestRun(task: Pick<TaskDetail, "artifacts">, testRunId: string): ArtifactDto[] {
  return task.artifacts.filter((a) => a.testRunId === testRunId && a.type !== "LOG");
}

/** The Playwright HTML report entry point among a Test Run's Artifacts, if it was copied out. */
export function findReport(artifacts: readonly ArtifactDto[]): ArtifactDto | null {
  return artifacts.find((a) => a.type === "REPORT" && /(^|\/)index\.html$/.test(a.name)) ?? null;
}

export function taskCoverageSpecPath(task: Pick<TaskDetail, "testRuns" | "events">): string | null {
  const fromRuns = [...task.testRuns]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .find((r) => Boolean(r.generatedSpecPath))?.generatedSpecPath;
  if (fromRuns) return fromRuns;
  for (const event of [...task.events].reverse()) {
    if (event.type !== "VERIFY_COVERAGE_DECIDED") continue;
    const parsed = VerifyCoverageDecidedPayloadSchema.safeParse(event.payload);
    if (parsed.success && parsed.data.generatedSpecPath) return parsed.data.generatedSpecPath;
  }
  return null;
}

export function taskPrReportLinks(task: Pick<TaskDetail, "events">): { commentUrl: string | null; videoUrl: string | null } {
  for (const event of [...task.events].reverse()) {
    if (event.type !== "PR_COMMENT_POSTED") continue;
    const parsed = PRCommentPostedPayloadSchema.safeParse(event.payload);
    if (parsed.success) {
      return {
        commentUrl: parsed.data.url,
        videoUrl: parsed.data.videoUrl ?? null,
      };
    }
  }
  return { commentUrl: null, videoUrl: null };
}

// ---- Approvals -------------------------------------------------------------

/**
 * Split approvals into what renders full-size vs folded. Only the latest
 * approval is current: when it is PENDING, every decided approval is
 * superseded; otherwise the newest decided approval is current.
 */
export function splitApprovals(approvals: readonly ApprovalDto[]): {
  pendingApproval: ApprovalDto | null;
  currentDecided: ApprovalDto | null;
  olderDecided: ApprovalDto[];
} {
  const sorted = [...approvals].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const pendingApproval = sorted[0]?.status === "PENDING" ? sorted[0] : null;
  const decided = sorted.filter((a) => a.status !== "PENDING");
  if (pendingApproval) return { pendingApproval, currentDecided: null, olderDecided: decided };
  const [currentDecided, ...olderDecided] = decided;
  return { pendingApproval: null, currentDecided: currentDecided ?? null, olderDecided };
}

// ---- Activity feed --------------------------------------------------------

export interface ActivityLine {
  id: string;
  at: string;
  line: string;
  agentRunId: string | null;
  testRunId: string | null;
}

export const MAX_ACTIVITY_LINES = 1000;

export function appendActivity(
  lines: readonly ActivityLine[],
  message: Extract<SseMessage, { kind: "agent_output" }>,
): ActivityLine[] {
  const next: ActivityLine[] = [
    ...lines,
    {
      id: crypto.randomUUID(),
      at: message.at,
      line: message.line,
      agentRunId: message.agentRunId,
      testRunId: message.testRunId,
    },
  ];
  return next.length > MAX_ACTIVITY_LINES ? next.slice(next.length - MAX_ACTIVITY_LINES) : next;
}

export function linesForRun(lines: readonly ActivityLine[], run: Run): ActivityLine[] {
  return lines.filter((l) => (run.kind === "agent" ? l.agentRunId === run.run.id : l.testRunId === run.run.id));
}

export function upsertChatItem(
  items: readonly AgentChatItemDto[],
  incoming: AgentChatItemDto,
): AgentChatItemDto[] {
  const idx = items.findIndex((existing) =>
    incoming.itemKey
      ? existing.agentRunId === incoming.agentRunId && existing.itemKey === incoming.itemKey
      : existing.id === incoming.id,
  );
  const next =
    idx >= 0
      ? items.map((existing, i) => (i === idx ? incoming : existing))
      : [...items, incoming];
  if (next.length > 500) {
    return next.slice(-500);
  }
  return next;
}

export function chatItemsForRun(
  items: readonly AgentChatItemDto[],
  agentRunId: string,
): AgentChatItemDto[] {
  return items.filter((item) => item.agentRunId === agentRunId);
}

// ---- Applying Events to the cached detail ---------------------------------

const StageEnteredPayloadSchema = z.object({
  stageId: z.string(),
  stageKind: TaskStageKindSchema,
  stageVisit: z.number().int().positive(),
});

const TaskFailedPayloadSchema = z.object({ error: z.string().nullable().optional() });
const PrCreatedPayloadSchema = z.object({
  number: z.number().int().nullable().optional(),
  url: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
});
const DeploymentUpdatedPayloadSchema = z.object({
  deploymentId: z.string(),
  to: DeploymentStatusSchema,
  url: z.string().nullable().optional(),
});

export interface ApplyDetailResult {
  detail: TaskDetail;
  /** True when the Event touched an entity the page cannot rebuild from the payload; refetch. */
  reconcile: boolean;
}

/**
 * Applies one Event to the cached TaskDetail. Every Event is appended to the
 * timeline; Task-level fields are patched from the payload; anything that
 * changes a run, Review, Question, Approval, Artifact, or Deployment asks for a
 * refetch so the page shows the persisted row rather than a guess.
 */
export function applyEventToDetail(detail: TaskDetail, event: EventDto): ApplyDetailResult {
  if (event.taskId !== detail.id) return { detail, reconcile: false };
  const events = detail.events.some((e) => e.id === event.id) ? detail.events : [...detail.events, event];
  const base: TaskDetail = { ...detail, events, updatedAt: event.createdAt };

  switch (event.type) {
    case "TASK_STAGE_CHANGED": {
      const parsed = TaskStageChangedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      return {
        detail: {
          ...base,
          stageId: parsed.data.toStageId,
          stageKind: parsed.data.toStageKind,
          stageVisit: parsed.data.stageVisit,
          status: parsed.data.status,
          stageEnteredAt: event.createdAt,
          error: null,
        },
        reconcile: true,
      };
    }
    case "STAGE_ENTERED": {
      const parsed = StageEnteredPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      return {
        detail: {
          ...base,
          stageId: parsed.data.stageId,
          stageKind: parsed.data.stageKind,
          stageVisit: parsed.data.stageVisit,
          stageEnteredAt: event.createdAt,
        },
        reconcile: false,
      };
    }
    case "TASK_STATUS_CHANGED": {
      const parsed = TaskStatusChangedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      return { detail: { ...base, status: parsed.data.status }, reconcile: false };
    }
    case "TASK_FAILED": {
      const parsed = TaskFailedPayloadSchema.safeParse(event.payload);
      return {
        detail: {
          ...base,
          status: "FAILED",
          error: parsed.success ? (parsed.data.error ?? base.error) : base.error,
        },
        reconcile: false,
      };
    }
    case "TASK_RETRIED":
      return { detail: { ...base, error: null }, reconcile: true };
    case "PR_CREATED": {
      const parsed = PrCreatedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      return {
        detail: {
          ...base,
          pullRequestNumber: parsed.data.number ?? base.pullRequestNumber,
          pullRequestUrl: parsed.data.url ?? base.pullRequestUrl,
          branchName: parsed.data.branch ?? base.branchName,
        },
        reconcile: false,
      };
    }
    case "AGENT_RUN_STARTED": {
      const parsed = AgentRunStartedPayloadSchema.safeParse(event.payload);
      if (!parsed.success || base.agentRuns.some((r) => r.id === parsed.data.agentRunId)) {
        return { detail: base, reconcile: true };
      }
      const stub: AgentRunDto = {
        id: parsed.data.agentRunId,
        taskId: base.id,
        stageId: parsed.data.stageId,
        stageVisit: parsed.data.stageVisit,
        agent: parsed.data.agent,
        reviewerId: parsed.data.reviewerId ?? null,
        componentId: parsed.data.componentId ?? null,
        status: "RUNNING",
        controlState: "RUNNING",
        pausedAt: null,
        totalPausedMs: 0,
        attempt: parsed.data.attempt ?? 1,
        opencodeSessionId: null,
        model: parsed.data.model ?? "",
        executionRef: null,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: null,
        pricingTier: null,
        startedAt: event.createdAt,
        completedAt: null,
        exitCode: null,
        error: null,
        createdAt: event.createdAt,
      };
      return { detail: { ...base, status: "RUNNING", agentRuns: [...base.agentRuns, stub] }, reconcile: true };
    }
    case "AGENT_PAUSE_REQUESTED":
    case "AGENT_STEER_REQUESTED":
    case "AGENT_RUN_STEERED":
      return { detail: base, reconcile: true };
    case "AGENT_RUN_PAUSED": {
      const runId = typeof event.payload.agentRunId === "string" ? event.payload.agentRunId : null;
      return {
        detail: {
          ...base,
          agentRuns: runId
            ? base.agentRuns.map((r) =>
                r.id === runId ? { ...r, status: "PAUSED", controlState: "PAUSED", pausedAt: event.createdAt } : r,
              )
            : base.agentRuns,
        },
        reconcile: true,
      };
    }
    case "AGENT_RUN_RESUMED": {
      const runId = typeof event.payload.agentRunId === "string" ? event.payload.agentRunId : null;
      return {
        detail: {
          ...base,
          agentRuns: runId
            ? base.agentRuns.map((r) =>
                r.id === runId ? { ...r, status: "RUNNING", controlState: "RUNNING", pausedAt: null } : r,
              )
            : base.agentRuns,
        },
        reconcile: true,
      };
    }
    case "APPROVAL_DECIDED": {
      const parsed = ApprovalDecidedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      const { approvalId, decision, feedback } = parsed.data;
      const known = base.approvals.some((a) => a.id === approvalId);
      return {
        detail: {
          ...base,
          approvals: base.approvals.map((a) =>
            a.id === approvalId ? { ...a, status: decision, feedback: feedback ?? null, decidedAt: event.createdAt } : a,
          ),
        },
        reconcile: !known,
      };
    }
    case "DEPLOYMENT_UPDATED": {
      const parsed = DeploymentUpdatedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return { detail: base, reconcile: true };
      const { deploymentId, to, url } = parsed.data;
      const known = base.deployments.some((d) => d.id === deploymentId);
      return {
        detail: {
          ...base,
          deployments: base.deployments.map((d) =>
            d.id === deploymentId ? { ...d, status: to, url: url ?? d.url, lastPolledAt: event.createdAt } : d,
          ),
        },
        reconcile: !known,
      };
    }
    case "VERIFY_COVERAGE_DECIDED":
    case "PR_COMMENT_POSTED":
    case "GITHUB_CHECKS_STARTED":
    case "GITHUB_CHECKS_UPDATED":
    case "GITHUB_CHECKS_COMPLETED":
      return { detail: base, reconcile: true };
    default:
      return { detail: base, reconcile: true };
  }
}

// ---- Formatting -----------------------------------------------------------

export const RUN_KIND_LABEL: Record<RunKind, string> = {
  PLANNER: "Planner",
  DEVELOPER: "Developer",
  REVIEWER: "Reviewer",
  TEST_WRITER: "Test Writer",
  VERIFY: "Verify",
  COMMAND_GATE: "Command Gate",
  GITHUB_CHECKS: "GitHub Checks",
  PREVIEW: "Preview",
  STANDALONE_E2E: "Standalone E2E",
};

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function runDuration(run: { startedAt: string | null; completedAt: string | null }, now = Date.now()): number | null {
  if (!run.startedAt) return null;
  const end = run.completedAt ? Date.parse(run.completedAt) : now;
  return Math.max(0, end - Date.parse(run.startedAt));
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

export const formatTime = (iso: string) => timeFormat.format(new Date(iso));
export const formatDateTime = (iso: string) => dateTimeFormat.format(new Date(iso));

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Validates an external URL uses http: or https:, blocking javascript:/data:/vbscript: URIs. */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates an app/artifact URL is http:/https: or a root-relative path that
 * provably stays on this origin (no `//`, backslashes or control characters).
 */
export function safeAppUrl(raw: string | null | undefined, origin?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    return safeSameOriginPath(trimmed, { origin, allowSpaces: true });
  }
  return safeHttpUrl(trimmed);
}

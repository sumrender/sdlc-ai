import {
  AgentRunStartedPayloadSchema,
  ApprovalRequestedPayloadSchema,
  buildBoardColumns,
  DEFAULT_MAX_CONCURRENT_TASKS,
  findBlockingTasks,
  QuestionCreatedPayloadSchema,
  startAvailability as sharedStartAvailability,
  TaskCreatedPayloadSchema,
  TaskDeletedPayloadSchema,
  TaskStageChangedPayloadSchema,
  TaskStageKindSchema,
  TaskStatusChangedPayloadSchema,
  type ActionAvailability,
  type BoardColumn,
  type BoardTask,
  type EventDto,
  type ProjectConfigV3,
} from "@sdlc-ai/shared";
import { z } from "zod";

const byCreatedAt = (a: BoardTask, b: BoardTask) => a.createdAt.localeCompare(b.createdAt);

/** Builds ordered Kanban columns from `ProjectConfigV3` with tasks sorted oldest-first per column. */
export function groupTasksIntoColumns(
  config: ProjectConfigV3,
  tasks: readonly BoardTask[],
): BoardColumn<BoardTask>[] {
  const sorted = [...tasks].sort(byCreatedAt);
  return buildBoardColumns(config, sorted);
}

export interface BoardStartAvailabilityOptions {
  projectArchived?: boolean;
  orgActiveTaskCount?: number;
  maxOrgConcurrentTasks?: number;
}

export type BoardStartAvailability =
  | { allowed: true }
  | { allowed: false; reason: string; limitScope?: "project" | "org" };

/** Checks whether a TODO task can be started under the project's archive state and project/org concurrency limits. */
export function boardStartAvailability(
  tasks: readonly BoardTask[],
  candidate: BoardTask,
  limit: number = DEFAULT_MAX_CONCURRENT_TASKS,
  options?: BoardStartAvailabilityOptions,
): BoardStartAvailability {
  if (options?.projectArchived) {
    return { allowed: false, reason: "Project is archived. Restore it in Settings to start tasks." };
  }
  const base: ActionAvailability = sharedStartAvailability(candidate);
  if (!base.allowed) return base;
  const blockers = findBlockingTasks(tasks, candidate.id, limit);
  if (blockers.length > 0) {
    return {
      allowed: false,
      reason: `Max task limit reached (${blockers.length} of ${limit} active). Increase the limit in Settings to start more tasks.`,
      limitScope: "project",
    };
  }
  if (
    typeof options?.orgActiveTaskCount === "number" &&
    typeof options?.maxOrgConcurrentTasks === "number" &&
    options.orgActiveTaskCount >= options.maxOrgConcurrentTasks
  ) {
    return {
      allowed: false,
      reason: `Organization task limit reached (${options.orgActiveTaskCount} of ${options.maxOrgConcurrentTasks} active across projects). Wait for an active task to finish or increase the org limit in Settings.`,
      limitScope: "org",
    };
  }
  return { allowed: true };
}

export interface ApplyEventResult {
  tasks: BoardTask[];
  /** True when the list may be stale and should be refetched. */
  reconcile: boolean;
}

type Patch = (task: BoardTask) => BoardTask;

const StageEnteredPayloadSchema = z.object({
  stageId: z.string(),
  stageKind: TaskStageKindSchema,
  stageVisit: z.number().int().positive(),
});

const VerifyStartedPayloadSchema = z.object({
  componentId: z.string().nullable().optional(),
});

const TaskFailedPayloadSchema = z.object({
  error: z.string().nullable().optional(),
});

/** Returns a patch for the given Event, or null when its payload does not validate. */
function patchFor(event: EventDto): Patch | null | undefined {
  switch (event.type) {
    case "TASK_STAGE_CHANGED": {
      const parsed = TaskStageChangedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { toStageId, toStageKind, stageVisit, status } = parsed.data;
      return (task) => ({
        ...task,
        stageId: toStageId,
        stageKind: toStageKind,
        stageVisit,
        status,
        stageEnteredAt: event.createdAt,
        error: null,
        activeRunKind: null,
        activeReviewerId: null,
        activeComponentId: null,
        pendingQuestion: null,
        pendingApprovalId: null,
      });
    }
    case "STAGE_ENTERED": {
      const parsed = StageEnteredPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { stageId, stageKind, stageVisit } = parsed.data;
      return (task) => ({
        ...task,
        stageId,
        stageKind,
        stageVisit,
        stageEnteredAt: event.createdAt,
      });
    }
    case "TASK_STATUS_CHANGED": {
      const parsed = TaskStatusChangedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { status } = parsed.data;
      return (task) => ({
        ...task,
        status,
        activeRunKind: status === "RUNNING" || status === "PAUSED" ? task.activeRunKind : null,
        activeReviewerId: status === "RUNNING" || status === "PAUSED" ? task.activeReviewerId : null,
        activeComponentId: status === "RUNNING" || status === "PAUSED" ? task.activeComponentId : null,
      });
    }
    case "AGENT_RUN_STARTED": {
      const parsed = AgentRunStartedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { agent, reviewerId, componentId } = parsed.data;
      return (task) => ({
        ...task,
        status: "RUNNING",
        activeRunKind: agent,
        activeReviewerId: reviewerId ?? null,
        activeComponentId: componentId ?? null,
      });
    }
    case "VERIFY_STARTED": {
      const parsed = VerifyStartedPayloadSchema.safeParse(event.payload);
      return (task) => ({
        ...task,
        status: "RUNNING",
        activeRunKind: "VERIFY",
        activeReviewerId: null,
        activeComponentId: parsed.success ? (parsed.data.componentId ?? null) : null,
      });
    }
    case "COMMAND_GATE_STARTED":
      return (task) => ({
        ...task,
        status: "RUNNING",
        activeRunKind: "COMMAND_GATE",
        activeReviewerId: null,
        activeComponentId: null,
      });
    case "GITHUB_CHECKS_STARTED":
      return (task) => ({
        ...task,
        status: "RUNNING",
        activeRunKind: "GITHUB_CHECKS",
        activeReviewerId: null,
        activeComponentId: null,
      });
    case "AGENT_RUN_COMPLETED":
    case "AGENT_RUN_FAILED":
    case "VERIFY_COMPLETED":
    case "COMMAND_GATE_COMPLETED":
    case "GITHUB_CHECKS_COMPLETED":
      return (task) => ({
        ...task,
        activeRunKind: null,
        activeReviewerId: null,
        activeComponentId: null,
      });
    case "QUESTION_CREATED": {
      const parsed = QuestionCreatedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { question } = parsed.data;
      return (task) => ({
        ...task,
        status: "WAITING",
        activeRunKind: null,
        activeReviewerId: null,
        activeComponentId: null,
        pendingQuestion: question,
      });
    }
    case "QUESTION_ANSWERED":
      return (task) => ({ ...task, pendingQuestion: null });
    case "APPROVAL_REQUESTED": {
      const parsed = ApprovalRequestedPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return null;
      const { approvalId } = parsed.data;
      return (task) => ({
        ...task,
        status: "WAITING",
        activeRunKind: null,
        activeReviewerId: null,
        activeComponentId: null,
        pendingApprovalId: approvalId,
      });
    }
    case "APPROVAL_DECIDED":
      return (task) => ({ ...task, pendingApprovalId: null });
    case "TASK_FAILED": {
      const parsed = TaskFailedPayloadSchema.safeParse(event.payload);
      return (task) => ({
        ...task,
        status: "FAILED",
        activeRunKind: null,
        activeReviewerId: null,
        activeComponentId: null,
        error: parsed.success ? (parsed.data.error ?? task.error) : task.error,
      });
    }
    default:
      return undefined;
  }
}

export function applyEventToTasks(tasks: readonly BoardTask[], event: EventDto): ApplyEventResult {
  const unchanged = { tasks: [...tasks], reconcile: true };

  if (event.type === "TASK_CREATED") {
    const parsed = TaskCreatedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) return unchanged;
    const created = parsed.data.task;
    const exists = tasks.some((task) => task.id === created.id);
    return { tasks: exists ? [...tasks] : [...tasks, created], reconcile: false };
  }

  if (event.type === "TASK_DELETED") {
    if (!TaskDeletedPayloadSchema.safeParse(event.payload).success) return unchanged;
    return { tasks: tasks.filter((task) => task.id !== event.taskId), reconcile: false };
  }

  const patch = patchFor(event);
  if (!patch) return unchanged;

  const index = tasks.findIndex((task) => task.id === event.taskId);
  if (index === -1) return unchanged;

  const next = [...tasks];
  next[index] = patch(tasks[index]!);
  return { tasks: next, reconcile: false };
}

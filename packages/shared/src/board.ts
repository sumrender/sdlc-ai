import type { ProjectConfigV3 } from "./config";
import {
  AgentRunStartedPayloadSchema,
  ApprovalDecidedPayloadSchema,
  ApprovalRequestedPayloadSchema,
  BoardTaskListSchema,
  BoardTaskSchema,
  PRCommentPostedPayloadSchema,
  QuestionCreatedPayloadSchema,
  TaskCreatedPayloadSchema,
  TaskDeletedPayloadSchema,
  TaskStageChangedPayloadSchema,
  TaskStatusChangedPayloadSchema,
  VerifyCoverageDecidedPayloadSchema,
  type AgentRunStartedPayload,
  type ApprovalDecidedPayload,
  type ApprovalRequestedPayload,
  type BoardTask,
  type PRCommentPostedPayload,
  type QuestionCreatedPayload,
  type TaskCreatedPayload,
  type TaskDeletedPayload,
  type TaskStageChangedPayload,
  type TaskStageKind,
  type TaskStatus,
  type TaskStatusChangedPayload,
  type TaskSummary,
  type VerifyCoverageDecidedPayload,
} from "./domain";

export {
  AgentRunStartedPayloadSchema,
  ApprovalDecidedPayloadSchema,
  ApprovalRequestedPayloadSchema,
  BoardTaskListSchema,
  BoardTaskSchema,
  PRCommentPostedPayloadSchema,
  QuestionCreatedPayloadSchema,
  TaskCreatedPayloadSchema,
  TaskDeletedPayloadSchema,
  TaskStageChangedPayloadSchema,
  TaskStatusChangedPayloadSchema,
  VerifyCoverageDecidedPayloadSchema,
  type AgentRunStartedPayload,
  type ApprovalDecidedPayload,
  type ApprovalRequestedPayload,
  type BoardTask,
  type PRCommentPostedPayload,
  type QuestionCreatedPayload,
  type TaskCreatedPayload,
  type TaskDeletedPayload,
  type TaskStageChangedPayload,
  type TaskStatusChangedPayload,
  type VerifyCoverageDecidedPayload,
};

export interface BoardColumn<T = BoardTask> {
  id: string;
  name: string;
  kind: TaskStageKind;
  archived: boolean;
  tasks: T[];
}

/**
 * Builds ordered Kanban columns from a ProjectConfigV3 pipeline:
 * 1. `TODO`
 * 2. Every stage in `config.pipeline` in configured order
 * 3. Auto-synthesized orphaned columns (`archived: true`) for any task whose
 *    `stageId` is not `"TODO"`, `"DONE"`, or present in `config.pipeline`
 * 4. `DONE`
 */
export function buildBoardColumns<T extends Pick<TaskSummary, "stageId" | "stageKind">>(
  config: ProjectConfigV3,
  tasks: readonly T[],
): BoardColumn<T>[] {
  const todoColumn: BoardColumn<T> = {
    id: "TODO",
    name: "To Do",
    kind: "TODO",
    archived: false,
    tasks: [],
  };

  const pipelineColumns: BoardColumn<T>[] = config.pipeline.map((stage) => ({
    id: stage.id,
    name: stage.name,
    kind: stage.kind,
    archived: false,
    tasks: [],
  }));

  const doneColumn: BoardColumn<T> = {
    id: "DONE",
    name: "Done",
    kind: "DONE",
    archived: false,
    tasks: [],
  };

  const columnById = new Map<string, BoardColumn<T>>();
  columnById.set(todoColumn.id, todoColumn);
  for (const col of pipelineColumns) {
    columnById.set(col.id, col);
  }
  columnById.set(doneColumn.id, doneColumn);

  const orphanedColumns: BoardColumn<T>[] = [];

  for (const task of tasks) {
    let col = columnById.get(task.stageId);
    if (!col) {
      col = {
        id: task.stageId,
        name: task.stageId,
        kind: task.stageKind,
        archived: true,
        tasks: [],
      };
      columnById.set(col.id, col);
      orphanedColumns.push(col);
    }
    col.tasks.push(task);
  }

  orphanedColumns.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return [todoColumn, ...pipelineColumns, ...orphanedColumns, doneColumn];
}

/** A Task is active while executing pipeline work (excluding TODO, DONE, and DEPLOY). */
export function isActiveStage(stageKind: TaskStageKind): boolean {
  return stageKind !== "TODO" && stageKind !== "DONE" && stageKind !== "DEPLOY";
}

/**
 * A Task status is active while executing or holding container resources (RUNNING or PAUSED).
 * WAITING tasks are parked on human input with no live container and do not consume concurrency slots.
 */
export function isActiveTaskStatus(status: TaskStatus): boolean {
  return status === "RUNNING" || status === "PAUSED";
}

export function isActiveTask(task: Pick<TaskSummary, "stageKind" | "status">): boolean {
  return isActiveStage(task.stageKind) && isActiveTaskStatus(task.status);
}

/**
 * Start is refused while the number of other active Tasks reaches the
 * configured limit. Returns the Tasks that block Start (empty when allowed).
 */
export function findBlockingTasks<T extends Pick<BoardTask, "id" | "stageKind"> & { status?: TaskStatus }>(
  tasks: readonly T[],
  candidateId: string,
  limit = 1,
): T[] {
  const active = tasks.filter(
    (task) =>
      task.id !== candidateId &&
      isActiveStage(task.stageKind) &&
      (task.status === undefined || isActiveTaskStatus(task.status)),
  );
  return active.length >= limit ? active : [];
}

/**
 * Start is refused while any other Task is active. Returns the first Task that
 * blocks Start, or null when Start is allowed.
 */
export function findBlockingTask<T extends Pick<BoardTask, "id" | "stageKind"> & { status?: TaskStatus }>(
  tasks: readonly T[],
  candidateId: string,
): T | null {
  return findBlockingTasks(tasks, candidateId, 1)[0] ?? null;
}

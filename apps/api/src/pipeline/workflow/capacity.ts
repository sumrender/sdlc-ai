import { and, eq, ne, sql } from "drizzle-orm";
import { DEFAULT_MAX_CONCURRENT_TASKS, MAX_CONCURRENT_TASKS_ERROR_CODE } from "@sdlc-ai/shared";
import { organizations, projects, tasks, type ProjectRow, type TaskRow } from "../../db/schema.js";
import type { DbExecutor, DbTx } from "../../db/tenant.js";
import { HttpError } from "../../errors.js";
import { GLOBAL_START_LOCK_KEY, stageKindHoldsSlot, taskHoldsSlot, activeTasksCondition } from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** Execution-slot accounting: per-project, per-org and global concurrency caps. */
export class TaskCapacity {
  constructor(private readonly ctx: WorkflowContext) {}

  /**
   * Runs a claim that may move a Task into a slot-holding state. Like `start()`, it runs in a system
   * transaction holding the global start lock, so the capacity counts (which span organizations) and
   * the claim are atomic. Callers take the per-task lock inside `fn`; the global lock always comes first.
   */
  capacityTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
    return this.ctx.deps.dbScope.system().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GLOBAL_START_LOCK_KEY})`);
      return fn(tx);
    });
  }

  /**
   * Project / organization / platform caps, shared by every path that moves a Task into a
   * slot-holding state. Must run inside `capacityTransaction` (or `start()`'s equivalent). The Task
   * being moved is excluded so it can never count against itself.
   */
  async assertTaskCapacity(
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
    if (globalActive.length >= this.ctx.maxGlobalConcurrentTasks) {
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
  async assertCapacityForResume(tx: DbExecutor, task: TaskRow, targetStageKind: string): Promise<void> {
    if (taskHoldsSlot(task) || !stageKindHoldsSlot(targetStageKind)) return;
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, maxConcurrentTasks: projects.maxConcurrentTasks })
      .from(projects)
      .where(and(eq(projects.orgId, task.orgId), eq(projects.id, task.projectId)))
      .limit(1);
    if (!project) throw new HttpError(404, `Project not found: ${task.projectId}`);
    await this.assertTaskCapacity(tx, task.orgId, project, task.id);
  }
}

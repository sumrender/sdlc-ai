import { and, count, eq, inArray } from "drizzle-orm";
import { agentRuns, taskPreviews, taskSandboxes, testRuns, type TaskSandboxRow } from "../../db/schema.js";
import { isUuid } from "../../pipeline/tasks.js";
import type { SandboxContext } from "./context.js";

export const SANDBOX_ACTIVE_STATUSES = ["STARTING", "ACTIVE", "IDLE"] as const;

export function isActiveSandbox(row: Pick<TaskSandboxRow, "status">): boolean {
  return (SANDBOX_ACTIVE_STATUSES as readonly string[]).includes(row.status);
}

/** Read-side queries over `task_sandboxes` and the runs attached to a sandbox. */
export class SandboxStore {
  constructor(private readonly ctx: SandboxContext) {}

  async getSandbox(sandboxId: string): Promise<TaskSandboxRow | null> {
    if (!isUuid(sandboxId)) return null;
    const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select().from(taskSandboxes).where(eq(taskSandboxes.id, sandboxId)).limit(1),
    );
    return row ?? null;
  }

  async getActiveSandboxForTask(orgId: string, taskId: string): Promise<TaskSandboxRow | null> {
    if (!isUuid(taskId)) return null;
    const [row] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(
          and(
            eq(taskSandboxes.orgId, orgId),
            eq(taskSandboxes.taskId, taskId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .limit(1),
    );
    return row ?? null;
  }

  async isSandboxActive(sandboxId: string): Promise<boolean> {
    const row = await this.getSandbox(sandboxId);
    if (!row) return false;
    return isActiveSandbox(row);
  }

  async countActiveRunsOnSandbox(orgId: string, sandboxId: string): Promise<number> {
    return this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [agentRes, testRes, previewRes] = await Promise.all([
        tx
          .select({ count: count() })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
            ),
          ),
        tx
          .select({ count: count() })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ count: count() })
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.sandboxId, sandboxId),
              inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
            ),
          ),
      ]);

      return (
        Number(agentRes[0]?.count ?? 0) +
        Number(testRes[0]?.count ?? 0) +
        Number(previewRes[0]?.count ?? 0)
      );
    });
  }
}

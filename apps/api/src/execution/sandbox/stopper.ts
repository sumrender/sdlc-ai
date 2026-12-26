import { and, eq, inArray } from "drizzle-orm";
import { taskSandboxes, type TaskSandboxRow } from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import { isUuid } from "../../pipeline/tasks.js";
import type { SandboxCommands } from "./commands.js";
import { delayMs, type SandboxContext } from "./context.js";
import { SANDBOX_ACTIVE_STATUSES } from "./store.js";

const GRACEFUL_STOP_POLL_MS = 200;

/** Ends sandboxes: single-flight stop (graceful or immediate) and marking dead ones FAILED. */
export class SandboxStopper {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly commands: SandboxCommands,
  ) {}

  async stopSandboxesForTask(orgId: string, taskId: string, reason = "Task stopped"): Promise<void> {
    await this.stopSandboxForTask(orgId, taskId, reason, {
      saveHandoff: false,
      forceImmediateStop: true,
    });
  }

  async stopSandboxForTask(
    orgId: string,
    taskId: string,
    reason: string,
    options?: { saveHandoff?: boolean; forceImmediateStop?: boolean },
  ): Promise<void> {
    if (!isUuid(taskId)) return;
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(
          and(
            eq(taskSandboxes.orgId, orgId),
            eq(taskSandboxes.taskId, taskId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        ),
    );

    for (const row of rows) {
      await this.stopSandboxRow(
        row,
        reason,
        options?.saveHandoff ?? true,
        options?.forceImmediateStop ?? false,
      );
    }
  }

  async stopSandboxRow(
    row: TaskSandboxRow,
    reason: string,
    saveHandoff = true,
    forceImmediateStop = false,
  ): Promise<void> {
    const existing = this.ctx.state.stopChains.get(row.id);
    if (existing) return existing;

    const work = (async () => {
      if (!forceImmediateStop && row.executionRef && this.ctx.state.activeStreams.has(row.id)) {
        await this.commands.enqueueOrSend(row.id, {
          type: "SHUTDOWN",
          reason,
          saveHandoff,
        });
        const deadline = Date.now() + this.ctx.settings.gracefulStopWaitMs;
        while (Date.now() < deadline) {
          // A failed inspect says nothing about the container: keep waiting out the grace window.
          const inspected = await this.ctx.inspectExecution(row.executionRef);
          if (inspected.ok && inspected.status.state !== "RUNNING") break;
          await delayMs(Math.min(GRACEFUL_STOP_POLL_MS, Math.max(10, deadline - Date.now())));
        }
      }

      if (row.executionRef) {
        await this.ctx.deps.executionPlane.stop(row.executionRef).catch((err) => {
          console.warn(`[sandbox-manager] Failed stopping sandbox ${row.id} (${row.executionRef}):`, err);
        });
      }

      this.ctx.closeStream(row.id);
      this.ctx.forgetSandboxState(row.id);

      const now = new Date();
      const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ status: "STOPPED", stoppedAt: now })
          .where(
            and(
              eq(taskSandboxes.orgId, row.orgId),
              eq(taskSandboxes.id, row.id),
              inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
            ),
          )
          .returning(),
      );

      if (updated) {
        await this.ctx.deps.bus.emit(
          row.taskId,
          "SANDBOX_STOPPED",
          { sandboxId: row.id, reason },
          { orgId: row.orgId, projectId: row.projectId },
        );
      }
    })().finally(() => {
      if (this.ctx.state.stopChains.get(row.id) === work) {
        this.ctx.state.stopChains.delete(row.id);
      }
    });

    this.ctx.state.stopChains.set(row.id, work);
    return work;
  }

  async markSandboxFailed(row: TaskSandboxRow, reason: string): Promise<void> {
    this.ctx.closeStream(row.id);
    this.ctx.forgetSandboxState(row.id);

    // A FAILED row is no longer tracked by anything, so make sure its execution is not left running
    // (e.g. an ECS task that is unhealthy but alive). Stopping an already-gone execution is a no-op.
    if (row.executionRef) {
      await this.ctx.deps.executionPlane.stop(row.executionRef).catch((err) => {
        console.warn(`[sandbox-manager] Failed stopping failed sandbox ${row.id} (${row.executionRef}):`, errorMessage(err));
      });
    }

    const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({ status: "FAILED", stoppedAt: new Date(), error: reason })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, row.id),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated) {
      await this.ctx.deps.bus.emit(
        row.taskId,
        "SANDBOX_FAILED",
        { sandboxId: row.id, error: reason },
        { orgId: row.orgId, projectId: row.projectId },
      );
      await this.ctx.deps.onSandboxDied?.(row.id, reason);
    }
  }
}

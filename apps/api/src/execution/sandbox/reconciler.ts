import { inArray } from "drizzle-orm";
import { taskSandboxes } from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import type { SandboxContext } from "./context.js";
import type { SandboxStopper } from "./stopper.js";
import { SANDBOX_ACTIVE_STATUSES, type SandboxStore } from "./store.js";

/** Periodic sweep: fails crashed sandboxes, enforces the lifetime cap and reaps idle ones. */
export class SandboxReconciler {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
    private readonly stopper: SandboxStopper,
  ) {}

  async reconcileSandboxes(): Promise<void> {
    const rows = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES])),
    );

    // Drop in-memory state for sandboxes that are no longer active (stopped or failed by any path).
    const activeIds = new Set(rows.map((row) => row.id));
    const tracked = new Set([
      ...this.ctx.state.pendingCommands.keys(),
      ...this.ctx.state.dispatchedRuns.keys(),
      ...this.ctx.state.missingSince.keys(),
    ]);
    for (const sandboxId of tracked) {
      if (activeIds.has(sandboxId)) continue;
      // Re-read: a sandbox created after the snapshot above is active and must keep its queue.
      const stillActive = await this.store.isSandboxActive(sandboxId).catch(() => true);
      if (!stillActive) this.ctx.forgetSandboxState(sandboxId);
    }

    for (const row of rows) {
      if (this.ctx.state.stopChains.has(row.id)) continue;

      if (!row.executionRef) {
        if (Date.now() - row.startedAt.getTime() > this.ctx.settings.reconcileGraceMs) {
          const reason = "Sandbox never received an execution ref";
          await this.stopper.markSandboxFailed(row, reason);
        }
        continue;
      }

      const inspected = await this.ctx.inspectExecution(row.executionRef);
      if (!inspected.ok) {
        // Transient backend error (e.g. throttled DescribeTasks): the state is unknown, so neither
        // fail nor reap this cycle. Mirrors the pipeline's reconcileActiveRuns, which skips on throw.
        console.warn(
          `[sandbox-manager] inspect failed for sandbox ${row.id}; skipping this reconcile cycle:`,
          errorMessage(inspected.error),
        );
        continue;
      }
      const status = inspected.status;
      if (status.state === "EXITED" || status.state === "MISSING") {
        const firstSeen = this.ctx.state.missingSince.get(row.id) ?? Date.now();
        this.ctx.state.missingSince.set(row.id, firstSeen);
        const graceMs = status.state === "EXITED" ? 0 : this.ctx.settings.reconcileGraceMs;
        if (Date.now() - firstSeen >= graceMs) {
          this.ctx.state.missingSince.delete(row.id);
          const reason = status.error ?? `Sandbox exited unexpectedly (${status.state})`;
          await this.stopper.markSandboxFailed(row, reason);
        }
        continue;
      }

      this.ctx.state.missingSince.delete(row.id);

      if (Date.now() - row.startedAt.getTime() >= this.ctx.settings.maxLifetimeMs) {
        // Hard cap regardless of activity. Runs still on it are settled by the pipeline reconciler
        // once the execution is gone; the next run for the task provisions a fresh sandbox.
        await this.stopper.stopSandboxRow(row, "Maximum sandbox lifetime reached", true, false);
        continue;
      }

      const activeCount = await this.store.countActiveRunsOnSandbox(row.orgId, row.id);
      if (activeCount === 0) {
        const idleElapsedMs = Date.now() - row.lastActivityAt.getTime();
        if (idleElapsedMs >= row.idleTimeoutSec * 1000) {
          await this.stopper.stopSandboxRow(row, "Idle timeout reached", true, false);
        }
      }
    }
  }
}

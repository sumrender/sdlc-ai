import { and, eq, inArray } from "drizzle-orm";
import type { SandboxHeartbeatPayload, SandboxReadyPayload } from "@sdlc-ai/shared";
import { taskSandboxes } from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import { isUuid } from "../../pipeline/tasks.js";
import type { SandboxCommands } from "./commands.js";
import type { SandboxContext } from "./context.js";
import { isActiveSandbox, SANDBOX_ACTIVE_STATUSES, type SandboxStore } from "./store.js";

/** Applies what the sandbox daemon reports (ready, heartbeat, run finished) to the sandbox's status. */
export class SandboxWorkerEvents {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
    private readonly commands: SandboxCommands,
  ) {}

  async onRunCompleted(sandboxId: string | null | undefined, runId: string): Promise<void> {
    if (!sandboxId || !isUuid(sandboxId)) return;
    this.ctx.state.dispatchedRuns.get(sandboxId)?.delete(runId);
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return;
    }

    const activeCount = await this.store.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const now = new Date();
    if (activeCount === 0) {
      const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ status: "IDLE", lastActivityAt: now })
          .where(
            and(
              eq(taskSandboxes.orgId, row.orgId),
              eq(taskSandboxes.id, sandboxId),
              inArray(taskSandboxes.status, ["STARTING", "ACTIVE"]),
            ),
          )
          .returning(),
      );
      if (updated) {
        await this.ctx.deps.bus.emit(
          row.taskId,
          "SANDBOX_IDLE",
          { sandboxId },
          { orgId: row.orgId, projectId: row.projectId },
        );
      }
    } else {
      await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ lastActivityAt: now })
          .where(and(eq(taskSandboxes.orgId, row.orgId), eq(taskSandboxes.id, sandboxId))),
      );
    }
  }

  async onSandboxReady(sandboxId: string, payload: SandboxReadyPayload): Promise<boolean> {
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return false;
    }

    const activeCount = await this.store.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const nextStatus = activeCount > 0 ? "ACTIVE" : "IDLE";
    const now = new Date();
    const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          status: nextStatus,
          ...(payload.workspaceHeadSha !== undefined ? { workspaceHeadSha: payload.workspaceHeadSha } : {}),
          setupComponentIds: payload.setupComponentIds,
          availableSkills: payload.availableSkills,
          lastActivityAt: now,
        })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated && nextStatus === "IDLE" && row.status !== "IDLE") {
      await this.ctx.deps.bus.emit(
        row.taskId,
        "SANDBOX_IDLE",
        { sandboxId },
        { orgId: row.orgId, projectId: row.projectId },
      );
    }
    return Boolean(updated);
  }

  async onSandboxHeartbeat(sandboxId: string, payload: SandboxHeartbeatPayload): Promise<boolean> {
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return false;
    }

    // The DB is the authority on whether the sandbox has work. A heartbeat is only liveness: it must
    // not push `lastActivityAt` forward on its own, or an idle sandbox would never reach its idle
    // timeout. Run ids the daemon reports but the DB no longer tracks do not count as activity either.
    const activeDbCount = await this.store.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const nextStatus = payload.activeRunIds.length > 0 || activeDbCount > 0 ? "ACTIVE" : "IDLE";
    const now = new Date();

    const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          ...(row.status !== "STARTING" || nextStatus === "ACTIVE" ? { status: nextStatus } : {}),
          ...(payload.workspaceHeadSha !== undefined ? { workspaceHeadSha: payload.workspaceHeadSha } : {}),
          ...(payload.setupComponentIds.length > 0 ? { setupComponentIds: payload.setupComponentIds } : {}),
          ...(activeDbCount > 0 ? { lastActivityAt: now } : {}),
        })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated && activeDbCount > 0) {
      await this.commands.redispatchUndeliveredRuns(sandboxId, payload.activeRunIds).catch((err) => {
        console.warn(`[sandbox-manager] run re-dispatch failed for sandbox ${sandboxId}:`, errorMessage(err));
      });
    }

    return Boolean(updated);
  }
}

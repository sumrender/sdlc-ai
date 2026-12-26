import { and, eq, inArray } from "drizzle-orm";
import type { SandboxCommand } from "@sdlc-ai/shared";
import { agentRuns, taskPreviews, taskSandboxes, testRuns, type TaskSandboxRow } from "../../db/schema.js";
import { SandboxError } from "../../errors.js";
import { isUuid } from "../../pipeline/tasks.js";
import type { SandboxContext, SandboxStreamSink } from "./context.js";
import { isActiveSandbox, SANDBOX_ACTIVE_STATUSES, type SandboxStore } from "./store.js";
import type { SandboxTokens } from "./tokens.js";

/** Outbound command channel: SSE stream attachment, buffering while detached, and run (re-)dispatch. */
export class SandboxCommands {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
    private readonly tokens: SandboxTokens,
  ) {}

  async enqueueOrSend(sandboxId: string, command: SandboxCommand): Promise<void> {
    const stream = this.ctx.state.activeStreams.get(sandboxId);
    if (stream) {
      try {
        await stream.send(command);
        return;
      } catch {
        // Fall through to queue so the next SSE reconnect receives the command.
      }
    }
    this.queueCommands(sandboxId, [command]);
  }

  /** Appends to a sandbox's pending queue, keeping it within `maxPendingCommands` (oldest dropped). */
  private queueCommands(sandboxId: string, commands: readonly SandboxCommand[], position: "back" | "front" = "back"): void {
    const current = this.ctx.state.pendingCommands.get(sandboxId) ?? [];
    const queue = position === "front" ? [...commands, ...current] : [...current, ...commands];
    const overflow = queue.length - this.ctx.settings.maxPendingCommands;
    if (overflow > 0) {
      const dropped = queue.splice(0, overflow);
      console.warn(
        `[sandbox-manager] pending command queue for sandbox ${sandboxId} is full; dropped ${dropped.length} oldest command(s)`,
      );
      for (const cmd of dropped) {
        // Forget a dropped START_RUN so the heartbeat reconciliation can re-dispatch that run.
        if (cmd.type === "START_RUN") this.ctx.state.dispatchedRuns.get(sandboxId)?.delete(cmd.runId);
      }
    }
    if (queue.length > 0) this.ctx.state.pendingCommands.set(sandboxId, queue);
    else this.ctx.state.pendingCommands.delete(sandboxId);
  }

  private markRunDispatched(sandboxId: string, runId: string): void {
    const set = this.ctx.state.dispatchedRuns.get(sandboxId) ?? new Set<string>();
    set.add(runId);
    this.ctx.state.dispatchedRuns.set(sandboxId, set);
  }

  async dispatchRun(
    sandbox: TaskSandboxRow,
    input: { runId: string; runSpecUrl: string; runToken: string },
  ): Promise<void> {
    const now = new Date();
    const nextStatus = sandbox.status === "IDLE" ? "ACTIVE" : sandbox.status;
    const touched = await this.ctx.deps.dbScope.forOrg(sandbox.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          ...(nextStatus !== sandbox.status ? { status: nextStatus } : {}),
          lastActivityAt: now,
        })
        .where(
          and(
            eq(taskSandboxes.orgId, sandbox.orgId),
            eq(taskSandboxes.id, sandbox.id),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning({ id: taskSandboxes.id }),
    );
    if (touched.length === 0) {
      // Never buffer a START_RUN for a sandbox that already stopped: nothing would ever drain it.
      throw new SandboxError(`Sandbox ${sandbox.id} is no longer active; cannot dispatch run ${input.runId}`);
    }

    this.markRunDispatched(sandbox.id, input.runId);
    await this.enqueueOrSend(sandbox.id, {
      type: "START_RUN",
      runId: input.runId,
      runSpecUrl: input.runSpecUrl,
      runToken: input.runToken,
    });
  }

  async sendRunControl(
    sandboxId: string,
    command: Extract<SandboxCommand, { type: "RUN_CONTROL" }>,
    orgId?: string,
  ): Promise<void> {
    if (!isUuid(sandboxId)) return;
    const resolvedOrgId = orgId ?? (await this.store.getSandbox(sandboxId))?.orgId;
    if (!resolvedOrgId) return;
    const touched = await this.ctx.deps.dbScope.forOrg(resolvedOrgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({ lastActivityAt: new Date() })
        .where(
          and(
            eq(taskSandboxes.orgId, resolvedOrgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning({ id: taskSandboxes.id }),
    );
    // A control for a stopped/unknown sandbox has no recipient; queueing it would leak the entry.
    if (touched.length === 0) return;
    await this.enqueueOrSend(sandboxId, command);
  }

  /**
   * Re-sends START_RUN for runs the DB still expects to execute on `sandboxId` (agent/test runs
   * QUEUED or RUNNING, previews STARTING) that the daemon does not report as active and that this
   * process never dispatched, i.e. commands lost with a previous API process. Runs this process
   * already dispatched (sent or still queued) are left alone. The daemon ignores a START_RUN for a
   * run it is executing or has completed, so a redundant re-send is harmless.
   *
   * Called from every heartbeat; `daemonActiveRunIds` is the heartbeat's `activeRunIds`.
   * Returns the run ids that were re-dispatched.
   */
  async redispatchUndeliveredRuns(sandboxId: string, daemonActiveRunIds: readonly string[]): Promise<string[]> {
    const sandbox = await this.store.getSandbox(sandboxId);
    if (!sandbox || !isActiveSandbox(sandbox)) {
      return [];
    }
    if (this.ctx.state.stopChains.has(sandboxId)) return [];

    const orgId = sandbox.orgId;
    const expected = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [agents, tests, previews] = await Promise.all([
        tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ id: testRuns.id })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ id: taskPreviews.id })
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.sandboxId, sandboxId),
              eq(taskPreviews.status, "STARTING"),
            ),
          ),
      ]);
      return [...agents, ...tests, ...previews].map((r) => r.id);
    });

    const known = new Set<string>(daemonActiveRunIds);
    const dispatched = this.ctx.state.dispatchedRuns.get(sandboxId);
    const base = this.ctx.controlPlaneBaseUrl;
    const redispatched: string[] = [];

    for (const runId of expected) {
      if (known.has(runId) || dispatched?.has(runId)) continue;
      const refreshed = await this.tokens.refreshRunToken(sandboxId, runId);
      if (!refreshed) continue;
      // Re-check after the awaits: a concurrent dispatchRun may have delivered it meanwhile.
      if (this.ctx.state.dispatchedRuns.get(sandboxId)?.has(runId)) continue;
      this.markRunDispatched(sandboxId, runId);
      await this.enqueueOrSend(sandboxId, {
        type: "START_RUN",
        runId,
        runSpecUrl: `${base}/internal/runs/${runId}/spec`,
        runToken: refreshed.token,
      });
      redispatched.push(runId);
    }

    if (redispatched.length > 0) {
      console.warn(
        `[sandbox-manager] re-dispatched ${redispatched.length} run(s) unknown to sandbox ${sandboxId}: ${redispatched.join(", ")}`,
      );
    }
    return redispatched;
  }

  /**
   * Attaches an outbound SSE stream for `sandboxId`, closing any superseded stream
   * and flushing queued commands in FIFO order.
   */
  attachStream(sandboxId: string, sink: SandboxStreamSink): () => void {
    const previous = this.ctx.state.activeStreams.get(sandboxId);
    if (previous && previous !== sink) {
      previous.close();
    }
    this.ctx.state.activeStreams.set(sandboxId, sink);

    const queued = this.ctx.state.pendingCommands.get(sandboxId);
    if (queued && queued.length > 0) {
      this.ctx.state.pendingCommands.delete(sandboxId);
      void (async () => {
        for (let i = 0; i < queued.length; i += 1) {
          const cmd = queued[i]!;
          if (this.ctx.state.activeStreams.get(sandboxId) !== sink) {
            await this.requeueUndelivered(sandboxId, queued.slice(i));
            return;
          }
          try {
            await sink.send(cmd);
          } catch {
            await this.requeueUndelivered(sandboxId, queued.slice(i));
            return;
          }
        }
      })();
    }

    return () => {
      if (this.ctx.state.activeStreams.get(sandboxId) === sink) {
        this.ctx.state.activeStreams.delete(sandboxId);
      }
    };
  }

  /** Puts commands a stream failed to deliver back at the head of the queue, unless the sandbox is gone. */
  private async requeueUndelivered(sandboxId: string, remaining: readonly SandboxCommand[]): Promise<void> {
    if (remaining.length === 0) return;
    const stillActive = await this.store.isSandboxActive(sandboxId).catch(() => true);
    if (!stillActive) {
      this.ctx.forgetSandboxState(sandboxId);
      return;
    }
    this.queueCommands(sandboxId, remaining, "front");
  }

  /** Closes every attached stream and drops buffered commands and dispatch bookkeeping. */
  shutdown(): void {
    const { activeStreams, pendingCommands, dispatchedRuns } = this.ctx.state;
    for (const [sandboxId, stream] of activeStreams.entries()) {
      activeStreams.delete(sandboxId);
      stream.close();
    }
    pendingCommands.clear();
    dispatchedRuns.clear();
  }
}

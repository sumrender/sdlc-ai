import { and, eq, inArray } from "drizzle-orm";
import type { RunControlState } from "@sdlc-ai/shared";
import { agentRuns, artifacts, testRuns } from "../../db/schema.js";
import { TenantArtifactStore } from "../../artifacts/store.js";
import { isControlPlaneTestRunRef } from "../github-checks.js";
import type { WorkflowContext } from "./context.js";

/** Stopping executions and releasing per-run in-memory state (log buffers, pending stops). */
export class RunCleanup {
  constructor(private readonly ctx: WorkflowContext) {}

  async flushLogBufferArtifact(
    orgId: string,
    taskId: string,
    stageId: string,
    runId: string,
    isAgent: boolean,
  ): Promise<void> {
    const buf = this.ctx.state.logBuffers.get(runId);
    this.ctx.state.logBuffers.delete(runId);
    if (!buf || buf.chunks.length === 0) return;

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const existing = await orgDb.query((tx) =>
      tx
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.taskId, taskId),
            eq(artifacts.type, "LOG"),
            isAgent ? eq(artifacts.agentRunId, runId) : eq(artifacts.testRunId, runId),
          ),
        )
        .limit(1),
    );
    if (existing.length > 0) return;

    const key = `tasks/${taskId}/runs/${runId}/run.log`;
    const stored = await TenantArtifactStore.forOrg(this.ctx.deps.artifacts, orgId).put(
      key,
      buf.chunks.join(""),
      "text/plain; charset=utf-8",
    );
    await orgDb.query((tx) =>
      tx.insert(artifacts).values({
        orgId,
        taskId,
        stageId,
        agentRunId: isAgent ? runId : null,
        testRunId: isAgent ? null : runId,
        type: "LOG",
        name: "run.log",
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      }),
    );
  }

  stopExecutionTracked(taskId: string, execRef: string): Promise<void> {
    if (isControlPlaneTestRunRef(execRef)) return Promise.resolve();
    const existing = this.ctx.state.inFlightStops.get(execRef);
    if (existing) return existing.promise;
    const promise = this.ctx.deps.executionPlane
      .stop(execRef)
      .catch(() => undefined)
      .finally(() => {
        if (this.ctx.state.inFlightStops.get(execRef)?.promise === promise) {
          this.ctx.state.inFlightStops.delete(execRef);
        }
      });
    this.ctx.state.inFlightStops.set(execRef, { taskId, promise });
    return promise;
  }

  async flushPendingStopsForTask(taskId: string): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [execRef, entry] of this.ctx.state.pendingStopTimers.entries()) {
      if (entry.taskId === taskId) {
        clearTimeout(entry.timer);
        this.ctx.state.pendingStopTimers.delete(execRef);
        promises.push(this.stopExecutionTracked(taskId, execRef));
      }
    }
    for (const entry of this.ctx.state.inFlightStops.values()) {
      if (entry.taskId === taskId) {
        promises.push(entry.promise);
      }
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  async flushAllPendingStops(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [execRef, entry] of this.ctx.state.pendingStopTimers.entries()) {
      clearTimeout(entry.timer);
      this.ctx.state.pendingStopTimers.delete(execRef);
      promises.push(this.stopExecutionTracked(entry.taskId, execRef));
    }
    for (const entry of this.ctx.state.inFlightStops.values()) {
      promises.push(entry.promise);
    }
    if (promises.length > 0) {
      await Promise.all(promises);
    }
  }

  async cleanupCancelledRuns(
    orgId: string,
    taskId: string,
    cancelledAgent: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
    cancelledTest: Array<{ id: string; stageId: string; executionRef: string | null; sandboxId: string | null }>,
  ): Promise<void> {
    for (const r of cancelledAgent) {
      await this.flushLogBufferArtifact(orgId, taskId, r.stageId, r.id, true).catch(() => undefined);
      this.ctx.state.activeRunSpecs.delete(r.id);
      this.ctx.state.runOrgIds.delete(r.id);
      this.ctx.state.missingOrExitedSince.delete(r.id);
      if (r.sandboxId) {
        await this.ctx.sandboxManager
          .sendRunControl(r.sandboxId, { type: "RUN_CONTROL", runId: r.id, kind: "CANCEL", message: "Cancelled" })
          .catch(() => undefined);
        await this.ctx.sandboxManager.onRunCompleted(r.sandboxId, r.id).catch(() => undefined);
      } else if (r.executionRef && !isControlPlaneTestRunRef(r.executionRef)) {
        const pending = this.ctx.state.pendingStopTimers.get(r.executionRef);
        if (pending) {
          clearTimeout(pending.timer);
          this.ctx.state.pendingStopTimers.delete(r.executionRef);
        }
        await this.ctx.deps.executionPlane.stop(r.executionRef).catch(() => undefined);
      }
    }
    for (const r of cancelledTest) {
      await this.flushLogBufferArtifact(orgId, taskId, r.stageId, r.id, false).catch(() => undefined);
      this.ctx.state.activeRunSpecs.delete(r.id);
      this.ctx.state.runOrgIds.delete(r.id);
      this.ctx.state.missingOrExitedSince.delete(r.id);
      if (r.sandboxId) {
        await this.ctx.sandboxManager
          .sendRunControl(r.sandboxId, { type: "RUN_CONTROL", runId: r.id, kind: "CANCEL", message: "Cancelled" })
          .catch(() => undefined);
        await this.ctx.sandboxManager.onRunCompleted(r.sandboxId, r.id).catch(() => undefined);
      } else if (r.executionRef && !isControlPlaneTestRunRef(r.executionRef)) {
        const pending = this.ctx.state.pendingStopTimers.get(r.executionRef);
        if (pending) {
          clearTimeout(pending.timer);
          this.ctx.state.pendingStopTimers.delete(r.executionRef);
        }
        await this.ctx.deps.executionPlane.stop(r.executionRef).catch(() => undefined);
      }
    }
  }

  async cancelActiveRuns(orgId: string, taskId: string, reason: string): Promise<void> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const now = new Date();
    const cancelledPatch = { status: "CANCELLED" as const, completedAt: now, error: reason };

    const [cancelledAgent, cancelledTest] = await orgDb.query((tx) =>
      Promise.all([
        tx
          .update(agentRuns)
          .set({
            ...cancelledPatch,
            controlState: "CANCEL_REQUESTED" as RunControlState,
            pausedAt: null,
          })
          .where(and(eq(agentRuns.taskId, taskId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .returning({
            id: agentRuns.id,
            stageId: agentRuns.stageId,
            executionRef: agentRuns.executionRef,
            sandboxId: agentRuns.sandboxId,
          }),
        tx
          .update(testRuns)
          .set(cancelledPatch)
          .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
          .returning({
            id: testRuns.id,
            stageId: testRuns.stageId,
            executionRef: testRuns.executionRef,
            sandboxId: testRuns.sandboxId,
          }),
      ]),
    );

    await this.cleanupCancelledRuns(orgId, taskId, cancelledAgent, cancelledTest);
  }
}

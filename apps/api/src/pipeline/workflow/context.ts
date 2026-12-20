import type { RunSpec } from "@sdlc-ai/shared";
import type { EphemeralE2EService } from "../../e2e/service.js";
import type { TaskSandboxManager } from "../../execution/sandbox-manager.js";
import type { PreviewService } from "../../preview/service.js";
import type { Deps } from "../deps.js";
import type { WorkflowPeers } from "./peers.js";

/**
 * In-memory, per-process workflow state. There is exactly one instance per `WorkflowService`, owned by its
 * `WorkflowContext`; collaborators read and mutate it through `ctx.state` and never copy these maps.
 */
export class WorkflowRunState {
  /** Per-Task promise chain serialising state transitions (see `WorkflowContext.withTaskChain`). */
  readonly chains = new Map<string, Promise<void>>();
  readonly activeRunSpecs = new Map<string, RunSpec>();
  readonly runOrgIds = new Map<string, string>();
  readonly logBuffers = new Map<string, { chunks: string[]; bytes: number }>();
  readonly missingOrExitedSince = new Map<string, number>();
  adoptedTaskIds = new Set<string>();
  readonly inFlightLaunches = new Set<string>();
  readonly pendingStopTimers = new Map<string, { taskId: string; timer: ReturnType<typeof setTimeout> }>();
  readonly inFlightStops = new Map<string, { taskId: string; promise: Promise<void> }>();
  lastStalledSweepAt = 0;
}

export interface WorkflowContextInit {
  deps: Deps;
  sandboxManager: TaskSandboxManager;
  preview: PreviewService;
  e2e: EphemeralE2EService;
  reconcileGraceMs: number;
  maxGlobalConcurrentTasks: number;
  controlPlanePublicUrl: string;
  stalledTaskThresholdMs: number;
  /** Late-bound lookup of the sibling collaborators; only called after `WorkflowService` finished wiring. */
  resolvePeers: () => WorkflowPeers;
}

/**
 * Everything the workflow collaborators share: dependencies, settings, the single owner of in-memory state
 * and a late-bound handle on the sibling collaborators (`peers`), so collaborators can call each other
 * without construction-order cycles.
 */
export class WorkflowContext {
  readonly deps: Deps;
  readonly sandboxManager: TaskSandboxManager;
  readonly preview: PreviewService;
  readonly e2e: EphemeralE2EService;
  readonly reconcileGraceMs: number;
  readonly maxGlobalConcurrentTasks: number;
  readonly controlPlanePublicUrl: string;
  readonly stalledTaskThresholdMs: number;
  readonly state = new WorkflowRunState();
  private readonly resolvePeers: () => WorkflowPeers;

  constructor(init: WorkflowContextInit) {
    this.deps = init.deps;
    this.sandboxManager = init.sandboxManager;
    this.preview = init.preview;
    this.e2e = init.e2e;
    this.reconcileGraceMs = init.reconcileGraceMs;
    this.maxGlobalConcurrentTasks = init.maxGlobalConcurrentTasks;
    this.controlPlanePublicUrl = init.controlPlanePublicUrl;
    this.stalledTaskThresholdMs = init.stalledTaskThresholdMs;
    this.resolvePeers = init.resolvePeers;
  }

  get peers(): WorkflowPeers {
    return this.resolvePeers();
  }

  withTaskChain<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const chains = this.state.chains;
    const previous = chains.get(taskId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(taskId, tail);
    return run.finally(() => {
      if (chains.get(taskId) === tail) {
        chains.delete(taskId);
      }
    });
  }

  dropTaskState(taskId: string): void {
    const state = this.state;
    state.chains.delete(taskId);
    this.preview.dropLogsForTask(taskId);
    for (const [runId, spec] of state.activeRunSpecs.entries()) {
      if (spec.taskId === taskId) {
        state.activeRunSpecs.delete(runId);
        state.runOrgIds.delete(runId);
        state.logBuffers.delete(runId);
        state.missingOrExitedSince.delete(runId);
      }
    }
  }
}

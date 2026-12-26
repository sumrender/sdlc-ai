import type {
  ProjectConfigV3,
  RunSpec,
  SandboxBootstrapSpec,
  SandboxCommand,
  SandboxHeartbeatPayload,
  SandboxReadyPayload,
} from "@sdlc-ai/shared";
import type { TaskRow, TaskSandboxRow } from "../db/schema.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { SandboxBootstrap } from "./sandbox/bootstrap.js";
import { SandboxCommands } from "./sandbox/commands.js";
import {
  SandboxContext,
  type SandboxStreamSink,
  type TaskSandboxManagerDeps,
  type TaskSandboxManagerOptions,
} from "./sandbox/context.js";
import { SandboxProvisioner } from "./sandbox/provisioner.js";
import { SandboxReconciler } from "./sandbox/reconciler.js";
import { SandboxStopper } from "./sandbox/stopper.js";
import { SandboxStore } from "./sandbox/store.js";
import { SandboxTokens } from "./sandbox/tokens.js";
import { SandboxWorkerEvents } from "./sandbox/worker-events.js";

export {
  FORBIDDEN_WORKER_SECRET_NAMES,
  buildSandboxSidecarSecrets,
  computeSandboxConfigHash,
  extractProviderSecretNames,
  mergeLiveAgentBootstrapConfig,
} from "./sandbox/config.js";
export type { SandboxStreamSink, TaskSandboxManagerDeps, TaskSandboxManagerOptions } from "./sandbox/context.js";

/**
 * Manages the lifecycle of long-lived 1-container-per-task sandboxes (`task_sandboxes`):
 * serialized provisioning, config-drift replacement, outbound SSE command dispatch,
 * stage-scoped run token refresh, idle-timeout reaping, and crash reconciliation.
 *
 * Facade: each public method delegates to a collaborator under `./sandbox/`; they share one `SandboxContext`,
 * which owns all in-memory state.
 */
export class TaskSandboxManager {
  private readonly ctx: SandboxContext;
  private readonly store: SandboxStore;
  private readonly bootstrap: SandboxBootstrap;
  private readonly tokens: SandboxTokens;
  private readonly commands: SandboxCommands;
  private readonly workerEvents: SandboxWorkerEvents;
  private readonly stopper: SandboxStopper;
  private readonly provisioner: SandboxProvisioner;
  private readonly reconciler: SandboxReconciler;

  constructor(deps: TaskSandboxManagerDeps, options: TaskSandboxManagerOptions = {}) {
    this.ctx = new SandboxContext(deps, options);
    this.store = new SandboxStore(this.ctx);
    this.bootstrap = new SandboxBootstrap(this.ctx, this.store);
    this.tokens = new SandboxTokens(this.ctx, this.store);
    this.commands = new SandboxCommands(this.ctx, this.store, this.tokens);
    this.workerEvents = new SandboxWorkerEvents(this.ctx, this.store, this.commands);
    this.stopper = new SandboxStopper(this.ctx, this.commands);
    this.provisioner = new SandboxProvisioner(this.ctx, this.store, this.stopper);
    this.reconciler = new SandboxReconciler(this.ctx, this.store, this.stopper);
  }

  isEnabled(): boolean {
    return this.ctx.settings.enabled;
  }

  getSandbox(sandboxId: string): Promise<TaskSandboxRow | null> {
    return this.store.getSandbox(sandboxId);
  }

  getActiveSandboxForTask(orgId: string, taskId: string): Promise<TaskSandboxRow | null> {
    return this.store.getActiveSandboxForTask(orgId, taskId);
  }

  isSandboxActive(sandboxId: string): Promise<boolean> {
    return this.store.isSandboxActive(sandboxId);
  }

  resolveSandboxMcpContext(
    sandboxId: string,
  ): Promise<{ projectId: string; config: ProjectConfigV3; activeRunSpecs: RunSpec[] } | null> {
    return this.bootstrap.resolveSandboxMcpContext(sandboxId);
  }

  getBootstrapSpec(sandboxId: string): Promise<SandboxBootstrapSpec | null> {
    return this.bootstrap.getBootstrapSpec(sandboxId);
  }

  /** Returns the Task's healthy sandbox, provisioning or replacing it as needed; serialised per Task. */
  ensureSandbox(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    headSha?: string | null,
  ): Promise<TaskSandboxRow> {
    return this.provisioner.ensureSandbox(task, runtime, config, headSha);
  }

  dispatchRun(
    sandbox: TaskSandboxRow,
    input: { runId: string; runSpecUrl: string; runToken: string },
  ): Promise<void> {
    return this.commands.dispatchRun(sandbox, input);
  }

  sendRunControl(
    sandboxId: string,
    command: Extract<SandboxCommand, { type: "RUN_CONTROL" }>,
    orgId?: string,
  ): Promise<void> {
    return this.commands.sendRunControl(sandboxId, command, orgId);
  }

  onRunCompleted(sandboxId: string | null | undefined, runId: string): Promise<void> {
    return this.workerEvents.onRunCompleted(sandboxId, runId);
  }

  onSandboxReady(sandboxId: string, payload: SandboxReadyPayload): Promise<boolean> {
    return this.workerEvents.onSandboxReady(sandboxId, payload);
  }

  onSandboxHeartbeat(sandboxId: string, payload: SandboxHeartbeatPayload): Promise<boolean> {
    return this.workerEvents.onSandboxHeartbeat(sandboxId, payload);
  }

  /** Re-sends START_RUNs lost with a previous API process; returns the re-dispatched run ids. */
  redispatchUndeliveredRuns(sandboxId: string, daemonActiveRunIds: readonly string[]): Promise<string[]> {
    return this.commands.redispatchUndeliveredRuns(sandboxId, daemonActiveRunIds);
  }

  /** Attaches the sandbox's outbound SSE stream; returns a detach function. */
  attachStream(sandboxId: string, sink: SandboxStreamSink): () => void {
    return this.commands.attachStream(sandboxId, sink);
  }

  refreshSandboxToken(sandboxId: string): Promise<{ token: string; expiresAt: string } | null> {
    return this.tokens.refreshSandboxToken(sandboxId);
  }

  refreshRunToken(sandboxId: string, runId: string): Promise<{ token: string; expiresAt: string } | null> {
    return this.tokens.refreshRunToken(sandboxId, runId);
  }

  stopSandboxesForTask(orgId: string, taskId: string, reason?: string): Promise<void> {
    return this.stopper.stopSandboxesForTask(orgId, taskId, reason);
  }

  stopSandboxForTask(
    orgId: string,
    taskId: string,
    reason: string,
    options?: { saveHandoff?: boolean; forceImmediateStop?: boolean },
  ): Promise<void> {
    return this.stopper.stopSandboxForTask(orgId, taskId, reason, options);
  }

  stopSandboxRow(
    row: TaskSandboxRow,
    reason: string,
    saveHandoff?: boolean,
    forceImmediateStop?: boolean,
  ): Promise<void> {
    return this.stopper.stopSandboxRow(row, reason, saveHandoff, forceImmediateStop);
  }

  reconcileSandboxes(): Promise<void> {
    return this.reconciler.reconcileSandboxes();
  }

  async shutdown(): Promise<void> {
    this.commands.shutdown();
  }
}

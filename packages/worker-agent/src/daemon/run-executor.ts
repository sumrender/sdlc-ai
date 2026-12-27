import { WorkerCompletePayloadSchema, type RunSpec, type SandboxCommand } from "@sdlc-ai/shared";
import { ZodError } from "zod";
import { fetchRunSpec, type LogFn } from "../client.js";
import type { CompletionOutbox } from "../completion-outbox.js";
import { RunControlMonitor } from "../control.js";
import { cleanupSdlcOpenCodeFiles } from "../harness/opencode.js";
import type { AgentHarness } from "../harness/types.js";
import type { LocalProxy } from "../local-proxy.js";
import type { StageOutcome } from "../stages/common.js";
import type { executeStage } from "../stages/execute.js";
import type { TokenRefresher } from "../token-refresher.js";
import type { WorktreeLeaseManager } from "../worktree-leases.js";
import type { IdleTimer } from "./idle-timer.js";
import type { ActiveRunEntry, RunRegistry } from "./run-registry.js";
import { RunSession } from "./run-session.js";
import { RunWatchdog } from "./run-watchdog.js";
import type { SandboxWorkspace } from "./workspace.js";

type StartRunCommand = Extract<SandboxCommand, { type: "START_RUN" }>;
type RunControlCommand = Extract<SandboxCommand, { type: "RUN_CONTROL" }>;

export interface RunExecutorOptions {
  registry: RunRegistry;
  idleTimer: IdleTimer;
  workspace: SandboxWorkspace;
  worktrees: WorktreeLeaseManager;
  outbox: CompletionOutbox;
  localProxy: LocalProxy;
  tokenRefresher: TokenRefresher;
  harness: AgentHarness;
  executeStage: typeof executeStage;
  fetchImpl: typeof globalThis.fetch;
  log: LogFn;
  /** How long a finished run waits inline for its completion to be acknowledged before retrying in the background. */
  completionInlineWaitMs: number;
  computeWatchdogMs: (spec: RunSpec) => number;
  watchdogGraceMs: number;
}

/** Read-only stages execute in a detached worktree instead of the shared workspace. */
function isReadOnlyStage(spec: RunSpec): boolean {
  return spec.runKind !== "PREVIEW" && (spec.stageKind === "PLANNING" || spec.stageKind === "AGENT_REVIEW");
}

/** Resolves true once `settled` does, or false if that takes longer than `timeoutMs`. */
async function settlesWithin(settled: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const inTime = await Promise.race([
    settled.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return inTime;
}

/**
 * Where to report a run whose RunSpec (which carries `completeUrl`) never loaded. The control plane serves
 * both under `/internal/runs/:runId/`. Null when the spec URL does not have that shape.
 */
function completeUrlFor(runSpecUrl: string): string | null {
  const url = new URL(runSpecUrl);
  if (!url.pathname.endsWith("/spec")) return null;
  url.pathname = url.pathname.replace(/\/spec$/, "/complete");
  return url.toString();
}

/** Parse errors can quote the response body, which holds the run's secrets, so they are not repeated. */
function describeSpecError(err: unknown): string {
  if (err instanceof SyntaxError || err instanceof ZodError) return "the control plane returned an invalid RunSpec";
  return err instanceof Error ? err.message : String(err);
}

/** Executes the runs dispatched to this sandbox, from START_RUN to a queued completion. */
export class RunExecutor {
  constructor(private readonly options: RunExecutorOptions) {}

  /** Starts a run in the background, ignoring redelivered commands for runs already seen. */
  start(cmd: StartRunCommand): void {
    const { registry, idleTimer, outbox } = this.options;
    if (registry.isActiveOrCompleted(cmd.runId) || outbox.has(cmd.runId)) return;

    idleTimer.clear();
    const startedAt = Date.now();
    const controller = new AbortController();
    const entry: ActiveRunEntry = {
      runId: cmd.runId,
      runKind: "DEVELOPER",
      controller,
      control: new RunControlMonitor({
        runId: cmd.runId,
        runToken: cmd.runToken,
        outerController: controller,
        activePollMs: 10_000,
      }),
      batcher: null,
      earlyCommands: [],
      donePromise: Promise.resolve(),
    };
    entry.donePromise = this.run(cmd, entry, startedAt);
    registry.add(entry);
  }

  /** Forwards an operator control command to the run it targets, if it is active. */
  control(cmd: RunControlCommand): void {
    const entry = this.options.registry.get(cmd.runId);
    if (!entry) return;
    const command = {
      id: cmd.commandId,
      kind: cmd.kind,
      message: cmd.message,
      delivery: cmd.delivery,
      skillName: cmd.skillName,
      skillKind: cmd.skillKind,
    };
    if (entry.batcher === null) {
      entry.earlyCommands.push(command);
    }
    entry.control.pushCommand(command);
    if (cmd.kind === "CANCEL" && !entry.controller.signal.aborted) {
      entry.controller.abort(new Error(cmd.message ?? "Cancelled by operator"));
    }
  }

  private async run(cmd: StartRunCommand, entry: ActiveRunEntry, startedAt: number): Promise<void> {
    const { harness, localProxy, tokenRefresher, fetchImpl, log } = this.options;
    let spec: RunSpec;
    try {
      spec = await fetchRunSpec(cmd.runSpecUrl, cmd.runToken, undefined, entry.controller.signal);
    } catch (err) {
      const message = `Could not load the RunSpec: ${describeSpecError(err)}`;
      log(`${message} (run ${cmd.runId})`, "stderr");
      await this.finishWithoutSpec(cmd, entry, startedAt, message);
      return;
    }
    if (this.isCancelledBeforeStart(entry)) {
      await this.finishWithoutSpec(cmd, entry, startedAt, "Run cancelled");
      return;
    }

    const session = new RunSession({
      spec,
      runToken: cmd.runToken,
      controller: entry.controller,
      startedAt,
      harness,
      localProxy,
      tokenRefresher,
      fetchImpl,
    });
    // Replay any control commands received while fetchRunSpec was in flight.
    for (const pendingCmd of entry.earlyCommands.splice(0)) {
      session.control.pushCommand(pendingCmd);
    }
    entry.runKind = spec.runKind;
    entry.control = session.control;
    entry.batcher = session.batcher;

    const watchdog = this.createWatchdog(entry, session, startedAt);
    watchdog.start();
    const outcome = await this.executeToOutcome(session);
    watchdog.clear();

    // The watchdog already reported an evicted run and released its slot; a late
    // unwind must not report a second, different result.
    if (watchdog.evicted) {
      await this.cleanupWorkspace(spec);
      return;
    }
    const timedOut = watchdog.reason !== null && outcome.status !== "COMPLETED";
    await this.finishRun(
      entry,
      session,
      timedOut
        ? { ...outcome, status: "TIMED_OUT", exitCode: outcome.exitCode ?? 1, error: watchdog.reason }
        : outcome,
    );
  }

  private isCancelledBeforeStart(entry: ActiveRunEntry): boolean {
    return entry.controller.signal.aborted || entry.control.isCancelled();
  }

  /**
   * Reports a run that ended before its RunSpec loaded. Without this the control plane would keep it active
   * for as long as the sandbox lives, since a run in a live sandbox is assumed to be executing.
   */
  private async finishWithoutSpec(
    cmd: StartRunCommand,
    entry: ActiveRunEntry,
    startedAt: number,
    message: string,
  ): Promise<void> {
    const { signal } = entry.controller;
    const cancelled = this.isCancelledBeforeStart(entry);
    const cancelReason =
      entry.control.getCancelReason() ?? (signal.reason instanceof Error ? signal.reason.message : null);
    const completeUrl = completeUrlFor(cmd.runSpecUrl);
    entry.control.stop();
    if (completeUrl) {
      await this.deliverCompletion({
        runId: cmd.runId,
        completeUrl,
        payload: WorkerCompletePayloadSchema.parse({
          runId: cmd.runId,
          status: cancelled ? "CANCELLED" : "FAILED",
          exitCode: 1,
          error: cancelled ? (cancelReason ?? "Run cancelled") : message,
          durationMs: Math.max(0, Date.now() - startedAt),
        }),
        runToken: cmd.runToken,
      });
    } else {
      this.options.log(`Cannot report run ${cmd.runId}: unexpected RunSpec URL`, "stderr");
      this.options.registry.markCompleted(cmd.runId);
    }
    this.releaseSlot(entry);
  }

  private createWatchdog(entry: ActiveRunEntry, session: RunSession, startedAt: number): RunWatchdog {
    const { registry, outbox, log, computeWatchdogMs, watchdogGraceMs } = this.options;
    const { spec, batcher, control } = session;
    return new RunWatchdog({
      budgetMs: Math.max(1, computeWatchdogMs(spec)),
      graceMs: watchdogGraceMs,
      startedAt,
      isActive: () => registry.isActive(entry),
      isPaused: () => control.isPauseRequested(),
      getTotalPausedMs: () => control.getTotalPausedMs(),
      onExpire: (reason) => {
        batcher.push(`[watchdog] ${reason}; aborting run`, "stderr");
        control.pushCommand({ kind: "CANCEL", message: reason });
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new Error(reason));
        }
      },
      onEvict: (reason) => {
        log(`Evicting stuck run ${spec.runId}: ${reason}`, "stderr");
        session.stop();
        batcher.push(`ERROR: ${reason}`, "stderr");
        void session.closeStreams({ drainTimeoutMs: 0 });
        void outbox.enqueue({
          runId: spec.runId,
          completeUrl: spec.completeUrl,
          payload: session.buildCompletionPayload({ status: "TIMED_OUT", exitCode: 1, error: reason }),
          runToken: session.runToken,
        });
        registry.markCompleted(spec.runId);
        this.releaseSlot(entry);
      },
    });
  }

  /** Runs the stage and folds cancellation and thrown errors into its outcome. Never rejects. */
  private async executeToOutcome(session: RunSession): Promise<StageOutcome> {
    const { spec, batcher, control, signal } = session;
    try {
      batcher.push(
        `Starting run ${spec.runId} (stage=${spec.stageId}:${spec.stageKind}, kind=${spec.runKind}, attempt=${spec.attempt}, warm=true)`,
        "system",
      );
      let outcome = isReadOnlyStage(spec)
        ? await this.executeInWorktree(session)
        : await this.executeInWorkspace(session);

      if (session.isCancelled() && outcome.status !== "COMPLETED") {
        outcome = {
          ...outcome,
          status: "CANCELLED",
          error:
            control.getCancelReason() ??
            (signal.reason instanceof Error ? signal.reason.message : (outcome.error ?? "Run cancelled")),
        };
      }
      batcher.push(
        `Run finished with status=${outcome.status} (exitCode=${outcome.exitCode ?? "null"})`,
        "system",
      );
      return outcome;
    } catch (err) {
      const message = batcher.redact(err instanceof Error ? err.message : String(err));
      const outcome: StageOutcome = session.isCancelled()
        ? { status: "CANCELLED", exitCode: 1, error: message || "Run cancelled" }
        : { status: "FAILED", exitCode: 1, error: message };
      batcher.push(`ERROR: ${outcome.error}`, "stderr");
      return outcome;
    }
  }

  private async executeInWorktree(session: RunSession): Promise<StageOutcome> {
    const { worktrees, workspace, executeStage } = this.options;
    const { spec } = session;
    const isReview = spec.stageKind === "AGENT_REVIEW";
    const worktree = await worktrees.acquire({
      kind: isReview ? "AGENT_REVIEW" : "PLANNING",
      targetSha: isReview ? (spec.repo.headSha ?? workspace.headSha) : null,
      branchName: isReview ? spec.repo.branchName : null,
      defaultBranch: spec.repo.defaultBranch,
      gitProxyUrl: spec.gitProxyUrl,
      runToken: session.runToken,
      signal: session.signal,
    });
    try {
      session.control.start();
      return await executeStage(session.stageContext(worktree.path));
    } finally {
      await worktree.release();
    }
  }

  private async executeInWorkspace(session: RunSession): Promise<StageOutcome> {
    const { registry, workspace, executeStage } = this.options;
    const { spec } = session;
    // If a PREVIEW run is holding the workspace and a non-preview run arrives (e.g. Send Back), stop preview first.
    if (spec.runKind !== "PREVIEW") {
      await registry.stopPreviews(spec.runId);
    }
    return workspace.withLock(async () => {
      await workspace.prepareForRun(spec, session.runToken, session.batcher.log, session.signal);
      session.control.start();
      const outcome = await executeStage(session.stageContext(workspace.repoDir));
      if (spec.stageKind === "DEVELOPMENT" || spec.runKind === "TEST_WRITER") {
        workspace.recordCommit(outcome.commitSha);
      }
      return outcome;
    });
  }

  private async finishRun(entry: ActiveRunEntry, session: RunSession, outcome: StageOutcome): Promise<void> {
    const { spec } = session;
    session.stop();
    await this.cleanupWorkspace(spec);
    await session.closeStreams();
    await this.deliverCompletion({
      runId: spec.runId,
      completeUrl: spec.completeUrl,
      payload: session.buildCompletionPayload(outcome),
      runToken: session.runToken,
    });
    this.releaseSlot(entry);
  }

  /** Queues a completion and waits briefly for its delivery; the caller then releases the run slot. */
  private async deliverCompletion(completion: Parameters<CompletionOutbox["enqueue"]>[0]): Promise<void> {
    const { registry, outbox, log, completionInlineWaitMs } = this.options;
    const { runId } = completion;
    // Durable delivery: held in memory + on disk and retried with backoff until
    // the control plane acknowledges it. Wait briefly so the normal case stays
    // ordered; during an API outage the run slot is released and delivery
    // continues in the background (the sandbox stays alive meanwhile).
    if (!(await settlesWithin(outbox.enqueue(completion), completionInlineWaitMs))) {
      log(`Completion for ${runId} is still undelivered; retrying in the background`, "stderr");
    }
    if (!outbox.has(runId)) {
      registry.markCompleted(runId);
    }
  }

  /**
   * Read-only stages execute in a detached worktree, not `repoDir`: cleaning
   * `repoDir` for them would race with a concurrent run owning `repoDir`.
   */
  private async cleanupWorkspace(spec: RunSpec): Promise<void> {
    if (isReadOnlyStage(spec)) return;
    await cleanupSdlcOpenCodeFiles(this.options.workspace.repoDir).catch(() => undefined);
  }

  private releaseSlot(entry: ActiveRunEntry): void {
    this.options.registry.remove(entry);
    this.options.idleTimer.armIfIdle();
  }
}

import {
  WorkerControlResponseSchema,
  WorkerStateReportSchema,
  type AgentSkillKind,
  type ChatDeliveryMode,
  type RunControlState,
  type TokenUsage,
} from "@sdlc-ai/shared";
import type { LogFn } from "./client.js";
import type { StepUsage } from "./harness/event-formatter.js";

const DEFAULT_ACTIVE_POLL_MS = 1500;
const DEFAULT_PAUSED_POLL_MS = 1000;
const DEFAULT_USAGE_REPORT_INTERVAL_MS = 3000;
const DEFAULT_MAX_IDLE_PAUSE_MS = 30 * 60 * 1000;

export interface RunControlMonitorOptions {
  runId: string;
  controlUrl?: string;
  stateUrl?: string;
  runToken: string;
  outerController: AbortController;
  log?: LogFn;
  activePollMs?: number;
  pausedPollMs?: number;
  usageReportIntervalMs?: number;
  maxIdlePauseMs?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type PauseWaitResult =
  | { action: "resume"; steerMessages: string[] }
  | { action: "cancel"; reason: string };

export interface QueuedSteer {
  id: string;
  dbId?: string;
  message: string;
  delivery: ChatDeliveryMode;
  skillName?: string | null;
  skillKind?: AgentSkillKind | null;
}

export type LiveSteerHandler = (steer: QueuedSteer) => Promise<boolean>;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function emptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    pricingTier: null,
  };
}

export class RunControlMonitor {
  private readonly runId: string;
  private readonly controlUrl?: string;
  private readonly stateUrl?: string;
  private runToken: string;
  private readonly outerController: AbortController;
  private readonly log?: LogFn;
  private readonly activePollMs: number;
  private readonly pausedPollMs: number;
  private readonly usageReportIntervalMs: number;
  private maxIdlePauseMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;

  private controlState: RunControlState = "RUNNING";
  private paused = false;
  private pauseRequested = false;
  private cancelled = false;
  private cancelReason: string | null = null;
  private totalPausedMs = 0;
  private opencodeSessionId: string | null = null;

  private segmentController: AbortController | null = null;
  private segmentOuterCleanup: (() => void) | null = null;
  private segmentInterruptedForControl = false;

  private readonly seenCommandIds = new Set<string>();
  private readonly pendingAckCommandIds = new Set<string>();
  private readonly pendingApplyCommandIds = new Set<string>();
  private readonly queuedSteerMessages: QueuedSteer[] = [];
  private lastConsumedSteers: QueuedSteer[] = [];
  private liveSteerHandler: LiveSteerHandler | null = null;

  private usage: TokenUsage = emptyTokenUsage();
  private usageDirty = false;
  private lastUsageSentAt = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private reportInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(options: RunControlMonitorOptions) {
    this.runId = options.runId;
    this.controlUrl = options.controlUrl;
    this.stateUrl = options.stateUrl;
    this.runToken = options.runToken;
    this.outerController = options.outerController;
    this.log = options.log;
    this.activePollMs = options.activePollMs ?? DEFAULT_ACTIVE_POLL_MS;
    this.pausedPollMs = options.pausedPollMs ?? DEFAULT_PAUSED_POLL_MS;
    this.usageReportIntervalMs = options.usageReportIntervalMs ?? DEFAULT_USAGE_REPORT_INTERVAL_MS;
    this.maxIdlePauseMs = options.maxIdlePauseMs ?? DEFAULT_MAX_IDLE_PAUSE_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sleepImpl = options.sleep ?? defaultSleep;
  }

  start(): void {
    if (!this.controlUrl && !this.stateUrl) return;
    if (this.pollTimer || this.stopped) return;
    this.pollTimer = setInterval(() => {
      if (this.paused || this.stopped) return;
      void this.pollOnce();
      if (this.usageDirty && this.now() - this.lastUsageSentAt >= this.usageReportIntervalMs) {
        void this.reportState("RUNNING");
      }
    }, this.activePollMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.endSegment();
  }

  updateRunToken(runToken: string): void {
    this.runToken = runToken;
  }

  setLiveSteerHandler(handler: LiveSteerHandler | null): void {
    this.liveSteerHandler = handler;
  }

  private async dispatchLiveSteer(steer: QueuedSteer): Promise<void> {
    const handler = this.liveSteerHandler;
    if (!handler || this.paused || this.stopped) {
      this.queuedSteerMessages.push(steer);
      if (!this.paused) this.interruptSegment();
      return;
    }
    try {
      const ok = await handler(steer);
      if (ok) {
        if (steer.dbId) {
          this.pendingAckCommandIds.delete(steer.dbId);
          this.pendingApplyCommandIds.add(steer.dbId);
        }
        await this.reportState("RUNNING");
        return;
      }
    } catch {
      // Fall back to segment interruption below.
    }
    this.queuedSteerMessages.push(steer);
    if (!this.paused) this.interruptSegment();
  }

  /**
   * Accepts a `RUN_CONTROL` command pushed over the persistent sandbox SSE
   * stream without waiting for the next 1.5s control poll tick.
   */
  pushCommand(cmd: {
    id?: string;
    kind: "PAUSE" | "RESUME" | "STEER" | "PAUSE_AND_STEER" | "CANCEL";
    message?: string | null;
    delivery?: ChatDeliveryMode | null;
    skillName?: string | null;
    skillKind?: AgentSkillKind | null;
  }): void {
    if (this.stopped) return;
    if (cmd.kind === "CANCEL") {
      this.cancelled = true;
      this.cancelReason = cmd.message?.trim() || "Cancelled by operator";
      this.interruptSegment();
      if (!this.outerController.signal.aborted) {
        this.outerController.abort(new Error(this.cancelReason));
      }
      return;
    }

    const cmdId = cmd.id ?? `sse-${this.now()}-${this.seenCommandIds.size}`;
    if (this.seenCommandIds.has(cmdId)) return;
    this.seenCommandIds.add(cmdId);

    switch (cmd.kind) {
      case "PAUSE":
        this.pauseRequested = true;
        if (cmd.id) this.pendingAckCommandIds.add(cmd.id);
        this.interruptSegment();
        break;
      case "PAUSE_AND_STEER":
        this.pauseRequested = false;
        if (cmd.id) this.pendingAckCommandIds.add(cmd.id);
        if (cmd.message && cmd.message.trim().length > 0) {
          this.queuedSteerMessages.push({
            id: cmdId,
            ...(cmd.id ? { dbId: cmd.id } : {}),
            message: cmd.message.trim(),
            delivery: cmd.delivery ?? "interrupt",
            skillName: cmd.skillName ?? null,
            skillKind: cmd.skillKind ?? null,
          });
        }
        this.interruptSegment();
        break;
      case "STEER": {
        if (cmd.id) this.pendingAckCommandIds.add(cmd.id);
        const trimmedMsg = cmd.message?.trim() ?? "";
        const delivery: ChatDeliveryMode = cmd.delivery ?? "steer";
        if (trimmedMsg.length > 0) {
          const steerItem: QueuedSteer = {
            id: cmdId,
            ...(cmd.id ? { dbId: cmd.id } : {}),
            message: trimmedMsg,
            delivery,
            skillName: cmd.skillName ?? null,
            skillKind: cmd.skillKind ?? null,
          };
          if (!this.paused && (delivery === "steer" || delivery === "queue") && this.liveSteerHandler) {
            void this.dispatchLiveSteer(steerItem);
            break;
          }
          this.queuedSteerMessages.push(steerItem);
        }
        if (this.paused) {
          this.pauseRequested = false;
        } else {
          this.interruptSegment();
        }
        break;
      }
      case "RESUME":
        this.pauseRequested = false;
        if (cmd.id) this.pendingApplyCommandIds.add(cmd.id);
        break;
    }
  }

  beginSegment(outerSignal?: AbortSignal): AbortSignal {
    this.endSegment();
    const seg = new AbortController();
    this.segmentController = seg;
    this.segmentInterruptedForControl = false;

    const signalToWatch = outerSignal ?? this.outerController.signal;
    const onOuterAbort = (): void => {
      seg.abort(signalToWatch.reason ?? new Error("Run aborted"));
    };
    if (signalToWatch.aborted || this.cancelled) {
      seg.abort(signalToWatch.reason ?? new Error(this.cancelReason ?? "Run aborted"));
    } else {
      signalToWatch.addEventListener("abort", onOuterAbort, { once: true });
      this.segmentOuterCleanup = () => signalToWatch.removeEventListener("abort", onOuterAbort);
    }

    return seg.signal;
  }

  endSegment(): void {
    this.segmentOuterCleanup?.();
    this.segmentOuterCleanup = null;
    this.segmentController = null;
  }

  wasSegmentInterrupted(): boolean {
    return this.segmentInterruptedForControl;
  }

  isPauseRequested(): boolean {
    return this.pauseRequested;
  }

  isCancelled(): boolean {
    return this.cancelled || this.outerController.signal.aborted;
  }

  getCancelReason(): string | null {
    return this.cancelReason;
  }

  hasPendingSteer(): boolean {
    return this.queuedSteerMessages.length > 0;
  }

  hasPendingInterruption(): boolean {
    return (
      this.segmentInterruptedForControl ||
      this.pauseRequested ||
      this.queuedSteerMessages.length > 0 ||
      this.isCancelled()
    );
  }

  async takePendingInterruption(): Promise<{
    interrupted: boolean;
    cancelled: boolean;
    pauseRequested: boolean;
    hasSteer: boolean;
  }> {
    if (!this.hasPendingInterruption() && !this.stopped && this.controlUrl) {
      await this.pollOnce();
    }
    return {
      interrupted: this.hasPendingInterruption(),
      cancelled: this.isCancelled(),
      pauseRequested: this.pauseRequested,
      hasSteer: this.queuedSteerMessages.length > 0,
    };
  }

  setSessionId(sessionId: string | null | undefined): void {
    if (sessionId && sessionId.trim().length > 0) {
      this.opencodeSessionId = sessionId.trim();
    }
  }

  getSessionId(): string | null {
    return this.opencodeSessionId;
  }

  getTotalPausedMs(): number {
    return this.totalPausedMs;
  }

  getTotalUsage(): TokenUsage {
    return { ...this.usage };
  }

  addStepUsage(step: StepUsage): void {
    this.usage = {
      inputTokens: this.usage.inputTokens + step.inputTokens,
      outputTokens: this.usage.outputTokens + step.outputTokens,
      reasoningTokens: this.usage.reasoningTokens + step.reasoningTokens,
      cacheReadTokens: this.usage.cacheReadTokens + step.cacheReadTokens,
      cacheWriteTokens: this.usage.cacheWriteTokens + step.cacheWriteTokens,
      costUsd:
        step.costUsd !== null
          ? (this.usage.costUsd ?? 0) + step.costUsd
          : this.usage.costUsd,
      pricingTier: this.usage.pricingTier,
    };
    this.usageDirty = true;
    if (!this.paused && !this.stopped && this.now() - this.lastUsageSentAt >= this.usageReportIntervalMs) {
      void this.reportState("RUNNING");
    }
  }

  consumeSteers(): QueuedSteer[] {
    if (this.queuedSteerMessages.length === 0) {
      this.lastConsumedSteers = [];
      return [];
    }
    const out: QueuedSteer[] = [];
    for (const item of this.queuedSteerMessages.splice(0, this.queuedSteerMessages.length)) {
      out.push(item);
      this.pendingApplyCommandIds.add(item.dbId ?? item.id);
    }
    this.lastConsumedSteers = out;
    return out;
  }

  getLastConsumedSteers(): readonly QueuedSteer[] {
    return this.lastConsumedSteers;
  }

  consumeSteerMessages(): string[] {
    return this.consumeSteers().map((item) => item.message);
  }

  private interruptSegment(): void {
    this.segmentInterruptedForControl = true;
    if (this.segmentController && !this.segmentController.signal.aborted) {
      this.segmentController.abort(new Error("Interrupted by operator control"));
    }
  }

  async pollOnce(): Promise<void> {
    if (!this.controlUrl || this.stopped) return;
    if (this.pollInFlight) {
      await this.pollInFlight;
      return;
    }

    const doPoll = async (): Promise<void> => {
      try {
        const res = await this.fetchImpl(this.controlUrl!, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.runToken}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return;
        const raw: unknown = await res.json();
        const parsed = WorkerControlResponseSchema.safeParse(raw);
        if (!parsed.success) return;

        const data = parsed.data;
        this.controlState = data.controlState;
        if (data.maxIdlePauseMs !== undefined) {
          this.maxIdlePauseMs = data.maxIdlePauseMs;
        }

        if (data.controlState === "CANCEL_REQUESTED") {
          this.cancelled = true;
          this.cancelReason = "Cancelled by operator";
          this.interruptSegment();
          if (!this.outerController.signal.aborted) {
            this.outerController.abort(new Error(this.cancelReason));
          }
          return;
        }

        const ordered = [...data.commands].sort((a, b) => a.seq - b.seq);
        for (const cmd of ordered) {
          if (cmd.status === "APPLIED" || cmd.status === "SUPERSEDED" || this.seenCommandIds.has(cmd.id)) {
            continue;
          }
          this.seenCommandIds.add(cmd.id);

          switch (cmd.kind) {
            case "PAUSE":
              this.pauseRequested = true;
              this.pendingAckCommandIds.add(cmd.id);
              this.interruptSegment();
              break;

            case "PAUSE_AND_STEER":
              // 1-click Pause & Steer interrupts the active segment and queues steering without waiting for a separate Resume.
              this.pauseRequested = false;
              this.pendingAckCommandIds.add(cmd.id);
              if (cmd.message && cmd.message.trim().length > 0) {
                this.queuedSteerMessages.push({
                  id: cmd.id,
                  dbId: cmd.id,
                  message: cmd.message.trim(),
                  delivery: cmd.delivery ?? "interrupt",
                  skillName: cmd.skillName ?? null,
                  skillKind: cmd.skillKind ?? null,
                });
              }
              this.interruptSegment();
              break;

            case "STEER": {
              this.pendingAckCommandIds.add(cmd.id);
              const trimmedMsg = cmd.message?.trim() ?? "";
              const delivery: ChatDeliveryMode = cmd.delivery ?? "steer";
              if (trimmedMsg.length > 0) {
                const steerItem: QueuedSteer = {
                  id: cmd.id,
                  dbId: cmd.id,
                  message: trimmedMsg,
                  delivery,
                  skillName: cmd.skillName ?? null,
                  skillKind: cmd.skillKind ?? null,
                };
                if (!this.paused && (delivery === "steer" || delivery === "queue") && this.liveSteerHandler) {
                  void this.dispatchLiveSteer(steerItem);
                  break;
                }
                this.queuedSteerMessages.push(steerItem);
              }
              if (this.paused) {
                this.pauseRequested = false;
              } else {
                this.interruptSegment();
              }
              break;
            }

            case "RESUME":
              this.pauseRequested = false;
              this.pendingApplyCommandIds.add(cmd.id);
              break;
          }
        }

        if (
          data.controlState === "PAUSE_REQUESTED" &&
          !this.pauseRequested &&
          this.queuedSteerMessages.length === 0
        ) {
          this.pauseRequested = true;
          this.interruptSegment();
        }
      } catch {
        // Control polling is best-effort; transient network blips retry on the next tick.
      }
    };

    this.pollInFlight = doPoll();
    try {
      await this.pollInFlight;
    } finally {
      this.pollInFlight = null;
    }
  }

  async reportState(state: "RUNNING" | "PAUSED", note?: string | null): Promise<void> {
    if (!this.stateUrl) return;
    while (this.reportInFlight) {
      await this.reportInFlight.catch(() => undefined);
    }

    const ackedCommandIds = [...this.pendingAckCommandIds];
    const appliedCommandIds = [...this.pendingApplyCommandIds];
    this.pendingAckCommandIds.clear();
    this.pendingApplyCommandIds.clear();

    const payload = WorkerStateReportSchema.parse({
      runId: this.runId,
      state,
      opencodeSessionId: this.opencodeSessionId,
      ackedCommandIds,
      appliedCommandIds,
      totalPausedMs: this.totalPausedMs,
      usage: this.getTotalUsage(),
      note: note ?? null,
    });

    const requeueCommands = (): void => {
      for (const id of ackedCommandIds) this.pendingAckCommandIds.add(id);
      for (const id of appliedCommandIds) this.pendingApplyCommandIds.add(id);
    };

    const run = async (): Promise<void> => {
      try {
        const res = await this.fetchImpl(this.stateUrl!, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.runToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          this.usageDirty = false;
          this.lastUsageSentAt = this.now();
        } else {
          requeueCommands();
        }
      } catch {
        // Re-queue unacknowledged command IDs on failure so they can be retried.
        requeueCommands();
      }
    };

    this.reportInFlight = run();
    try {
      await this.reportInFlight;
    } finally {
      this.reportInFlight = null;
    }
  }

  async waitWhilePaused(): Promise<PauseWaitResult> {
    const pauseStartedAt = this.now();
    this.paused = true;
    await this.reportState("PAUSED");

    try {
      while (!this.stopped) {
        if (this.cancelled || this.outerController.signal.aborted) {
          return {
            action: "cancel",
            reason: this.cancelReason ?? "Run cancelled while paused",
          };
        }

        const pausedElapsed = Math.max(0, this.now() - pauseStartedAt);
        if (pausedElapsed >= this.maxIdlePauseMs) {
          this.cancelled = true;
          this.cancelReason = `Paused run exceeded ${Math.round(this.maxIdlePauseMs / 60_000)} minute idle limit`;
          this.log?.(this.cancelReason, "system");
          if (!this.outerController.signal.aborted) {
            this.outerController.abort(new Error(this.cancelReason));
          }
          return { action: "cancel", reason: this.cancelReason };
        }

        if (!this.pauseRequested) {
          const steerMessages = this.consumeSteerMessages();
          return { action: "resume", steerMessages };
        }

        await this.sleepImpl(this.pausedPollMs, this.outerController.signal);
        await this.pollOnce();
      }

      return { action: "cancel", reason: "Run monitor stopped" };
    } finally {
      this.totalPausedMs += Math.max(0, this.now() - pauseStartedAt);
      this.paused = false;
      if (!this.cancelled && !this.outerController.signal.aborted && !this.stopped) {
        await this.reportState("RUNNING");
      }
    }
  }
}

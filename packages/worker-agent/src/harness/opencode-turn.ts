import type { TokenUsage } from "@sdlc-ai/shared";
import type { QueuedSteer } from "../control.js";
import { OpenCodeEventTranslator } from "./event-translator.js";
import type { OpenCodeServerManager } from "./opencode-server.js";
import type { OpenCodeSessionApi, OpenCodeSessionInfo } from "./opencode-session-api.js";
import {
  asNonNegInt,
  formatSteerLogSummary,
  recordStepUsage,
  type PromptSkill,
  type SecretScrubber,
} from "./shared.js";
import type { HarnessRunOptions } from "./types.js";

/** Safety poll in case a terminal session event is missed across an SSE reconnect. */
const RECONCILE_POLL_MS = 15_000;
const LIVE_STEER_TIMEOUT_MS = 10_000;

export interface OpenCodeTurnResult {
  text: string;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
  serverFailed: boolean;
}

export interface OpenCodeTurnOptions {
  server: Pick<OpenCodeServerManager, "subscribeSession">;
  sessions: OpenCodeSessionApi;
  sessionId: string;
  prompt: string;
  skill: PromptSkill | null;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  run: Pick<HarnessRunOptions, "repoDir" | "control" | "onLine" | "onChatEvent">;
  scrubber: SecretScrubber;
  /** Run-wide usage accumulator; this turn's steps are added to it. */
  totalUsage: TokenUsage;
}

/**
 * One prompt → terminal-state cycle of an OpenCode session. The turn settles
 * exactly once, on whichever comes first: a terminal SSE event, a reconciled
 * session outcome, abort, timeout, a failed prompt request, or a server crash.
 */
class OpenCodeTurn {
  private readonly translator: OpenCodeEventTranslator;
  private settled = false;
  private timedOut = false;
  private cancelled = false;
  private serverFailed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reconcilePollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  /** Settles once the server has answered (or failed) the prompt request. */
  private promptRequest: Promise<void> | null = null;
  private promptRequestSettled = false;

  constructor(
    private readonly options: OpenCodeTurnOptions,
    private readonly resolve: (result: OpenCodeTurnResult) => void,
  ) {
    const { run, scrubber, totalUsage } = options;
    this.translator = new OpenCodeEventTranslator({
      repoDir: run.repoDir,
      scrubber,
      onLine: run.onLine,
      onChatEvent: run.onChatEvent,
      onStepUsage: (usage) => recordStepUsage(totalUsage, usage, run.control),
      onPermissionAsked: (requestId) => this.rejectPermission(requestId),
      onExecutionSucceeded: () => this.finish(0),
      onExecutionInterrupted: () => this.finishInterrupted(),
      onExecutionFailed: () => this.finishServerFailed(),
    });
  }

  start(): void {
    const { server, sessionId, signal, timeoutMs, run } = this.options;
    this.unsubscribe = server.subscribeSession(sessionId, {
      onEvent: (event) => {
        if (this.settled) return;
        this.translator.handleEvent(event);
      },
      onSseReconnect: () => {
        void this.reconcileSessionState();
      },
      onServerCrash: (err) => {
        this.logError(err.message);
        this.finishServerFailed();
      },
    });

    if (signal) {
      if (signal.aborted) {
        this.onAbort();
        return;
      }
      signal.addEventListener("abort", this.onAbort, { once: true });
    }

    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.interruptRemote();
      this.finish(1);
    }, Math.max(1000, timeoutMs));
    this.timer.unref?.();

    this.reconcilePollTimer = setInterval(() => {
      void this.reconcileSessionState();
    }, RECONCILE_POLL_MS);
    this.reconcilePollTimer.unref?.();

    run.control?.setLiveSteerHandler((steer) => this.deliverLiveSteer(steer));
    this.sendInitialPrompt();
  }

  private readonly onAbort = (): void => {
    this.cancelled = true;
    this.interruptRemote();
    this.finish(1);
  };

  private sendInitialPrompt(): void {
    const { sessions, sessionId, prompt, skill, timeoutMs } = this.options;
    const promptTimeoutMs = Math.min(Math.max(timeoutMs, 15_000), 300_000);
    // Deliberately not tied to `signal`: aborting the HTTP request does not tell us
    // whether the server accepted the prompt. Cancellation goes through
    // `interruptRemote`, which re-sends the interrupt after this request settles.
    this.promptRequest = sessions.sendPrompt(sessionId, { text: prompt, skill }, promptTimeoutMs).then(
      () => {
        this.promptRequestSettled = true;
      },
      (err: unknown) => {
        this.promptRequestSettled = true;
        if (this.settled) return;
        this.logError(err instanceof Error ? err.message : String(err));
        this.finishServerFailed();
      },
    );
  }

  private async deliverLiveSteer(steer: QueuedSteer): Promise<boolean> {
    if (this.settled || this.cancelled || this.timedOut) return false;
    const { sessions, sessionId, signal, run, scrubber } = this.options;
    try {
      await sessions.sendPrompt(
        sessionId,
        {
          text: steer.message,
          delivery: steer.delivery === "queue" ? "queue" : "steer",
          skill: steer.skillName ? { skillName: steer.skillName, skillKind: steer.skillKind ?? null } : null,
        },
        LIVE_STEER_TIMEOUT_MS,
        signal,
      );
      run.onLine(scrubber.scrub(formatSteerLogSummary([steer.message])), "system");
      return true;
    } catch {
      return false;
    }
  }

  private rejectPermission(requestId: string): void {
    const { sessions, sessionId } = this.options;
    void sessions.rejectPermission(sessionId, requestId).catch((err: unknown) => {
      this.logError(
        `Failed to reject permission ${requestId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private interruptRemote(): void {
    const { sessions, sessionId } = this.options;
    void sessions.interrupt(sessionId);
    // The prompt request may still be in flight: an interrupt that reaches the
    // server before the prompt is accepted would be a no-op and leave the
    // session running unobserved. Interrupt again once the prompt has landed.
    if (this.promptRequest && !this.promptRequestSettled) {
      void this.promptRequest.then(() => sessions.interrupt(sessionId));
    }
  }

  /** Reads the session's outcome over HTTP, for when its terminal SSE event was missed. */
  private async reconcileSessionState(): Promise<void> {
    const { sessions, sessionId } = this.options;
    try {
      // Until the server has taken this prompt, a resumed session still reports its previous turn's outcome.
      await this.promptRequest;
      if (this.settled) return;
      const info = await sessions.getInfo(sessionId);
      if (this.settled || !info?.outcome) return;

      let assistantText = "";
      if (!this.translator.hasCompletedText()) {
        assistantText = await sessions.getLatestAssistantText(sessionId);
        if (this.settled) return;
        // The text may have arrived over SSE meanwhile, which already logged it.
        if (!this.translator.hasCompletedText()) this.logAssistantText(assistantText);
      }
      this.recordSessionUsageIfMissing(info);

      if (info.outcome === "succeeded") {
        this.finish(0, assistantText);
      } else if (info.outcome === "interrupted") {
        this.finishInterrupted(assistantText);
      } else {
        this.finishServerFailed(assistantText);
      }
    } catch {
      // Keep waiting for SSE or next reconcile tick.
    }
  }

  private logAssistantText(text: string): void {
    const { run, scrubber } = this.options;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) run.onLine(scrubber.scrub(line.trimEnd()), "stdout");
    }
  }

  private recordSessionUsageIfMissing(info: OpenCodeSessionInfo): void {
    const { totalUsage, run } = this.options;
    const { tokens } = info;
    if (totalUsage.inputTokens !== 0 || totalUsage.outputTokens !== 0 || !tokens) return;
    recordStepUsage(
      totalUsage,
      {
        inputTokens: asNonNegInt(tokens.input),
        outputTokens: asNonNegInt(tokens.output),
        reasoningTokens: asNonNegInt(tokens.reasoning),
        cacheReadTokens: asNonNegInt(tokens.cache?.read),
        cacheWriteTokens: asNonNegInt(tokens.cache?.write),
        costUsd: typeof info.cost === "number" ? info.cost : null,
      },
      run.control,
    );
  }

  private logError(message: string): void {
    const { run, scrubber } = this.options;
    run.onLine(scrubber.scrub(`[stderr] ${message}`), "stderr");
  }

  private finishInterrupted(fallbackText = ""): void {
    this.cancelled = true;
    this.finish(1, fallbackText);
  }

  private finishServerFailed(fallbackText = ""): void {
    this.serverFailed = true;
    this.finish(1, fallbackText);
  }

  private finish(exitCode: number, fallbackText = ""): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    this.translator.flush();
    this.resolve({
      text: this.options.scrubber.scrub(this.translator.getStreamedText() || fallbackText),
      exitCode,
      timedOut: this.timedOut,
      cancelled: this.cancelled,
      serverFailed: this.serverFailed,
    });
  }

  private cleanup(): void {
    const { run, signal } = this.options;
    run.control?.setLiveSteerHandler(null);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reconcilePollTimer) {
      clearInterval(this.reconcilePollTimer);
      this.reconcilePollTimer = null;
    }
    signal?.removeEventListener("abort", this.onAbort);
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

/** Sends one prompt to a session and resolves when the turn ends (it does not reject on failure). */
export function runOpenCodeTurn(options: OpenCodeTurnOptions): Promise<OpenCodeTurnResult> {
  return new Promise((resolve) => {
    new OpenCodeTurn(options, resolve).start();
  });
}

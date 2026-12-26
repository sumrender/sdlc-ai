import type { RunSpec } from "@sdlc-ai/shared";

const MINUTE_MS = 60_000;
/** Time a run gets to unwind after its watchdog aborts it before it is evicted. */
export const WATCHDOG_GRACE_MS = 60_000;
/** How often a paused run is re-checked. */
const PAUSED_RECHECK_MS = 30_000;

/**
 * Upper bound on how long a run may stay active, derived from its configured
 * timeout. It is deliberately generous (a stage may chain several agent turns,
 * setup commands and fix loops, each with the configured timeout): the watchdog
 * exists to reclaim runs that are stuck, not to enforce the stage timeout.
 * Time spent paused by an operator is not counted.
 */
export function computeRunWatchdogMs(
  spec: Pick<RunSpec, "runKind" | "stageKind" | "timeoutSec" | "config">,
): number {
  const explicitMs = spec.timeoutSec ? spec.timeoutSec * 1000 : null;
  const timeouts = spec.config.agent.timeoutMin;
  if (spec.runKind === "PREVIEW") {
    // Previews are long-lived by design and normally ended by the control plane.
    return explicitMs !== null ? explicitMs + 10 * MINUTE_MS : 24 * 60 * MINUTE_MS;
  }
  if (spec.runKind === "TEST_WRITER") {
    return (explicitMs ?? timeouts.testWriter * MINUTE_MS) * 4 + 30 * MINUTE_MS;
  }
  switch (spec.stageKind) {
    case "DEVELOPMENT":
      return (explicitMs ?? timeouts.development * MINUTE_MS) * 4 + 30 * MINUTE_MS;
    case "PLANNING":
      return (explicitMs ?? timeouts.planning * MINUTE_MS) * 2 + 15 * MINUTE_MS;
    case "AGENT_REVIEW":
      return (explicitMs ?? timeouts.review * MINUTE_MS) * 2 + 15 * MINUTE_MS;
    default:
      // Verify / command-gate / e2e: test commands plus dependency setup.
      return explicitMs !== null ? explicitMs + 60 * MINUTE_MS : 6 * 60 * MINUTE_MS;
  }
}

export interface RunWatchdogOptions {
  budgetMs: number;
  graceMs: number;
  /** When the run was dispatched (epoch ms); the budget counts from here. */
  startedAt: number;
  /** Whether the run still holds its slot; once it does not, the watchdog does nothing. */
  isActive: () => boolean;
  isPaused: () => boolean;
  getTotalPausedMs: () => number;
  /** The budget ran out: abort the run. It has `graceMs` to release its slot. */
  onExpire: (reason: string) => void;
  /** The run ignored the abort: report it and release its slot. */
  onEvict: (reason: string) => void;
}

/**
 * Reclaims a run that never settles. It would otherwise stay active forever and
 * keep the daemon from ever idling out.
 */
export class RunWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expiredReason: string | null = null;
  private evictedRun = false;

  constructor(private readonly options: RunWatchdogOptions) {}

  /** Set once the run was aborted for exceeding its time budget. */
  get reason(): string | null {
    return this.expiredReason;
  }

  /** Whether the run ignored the abort and was already reported and released. */
  get evicted(): boolean {
    return this.evictedRun;
  }

  start(): void {
    const { budgetMs, startedAt } = this.options;
    this.arm(budgetMs - (Date.now() - startedAt), () => this.check());
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(delayMs: number, fn: () => void): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.options.isActive()) fn();
    }, Math.max(1, delayMs));
    this.timer.unref?.();
  }

  private check(): void {
    const { budgetMs, graceMs, startedAt, isPaused, getTotalPausedMs, onExpire } = this.options;
    if (isPaused()) {
      // Operator pauses do not consume the budget (they have their own idle limit).
      this.arm(Math.min(PAUSED_RECHECK_MS, budgetMs), () => this.check());
      return;
    }
    const activeMs = Date.now() - startedAt - getTotalPausedMs();
    if (activeMs < budgetMs) {
      this.arm(budgetMs - activeMs, () => this.check());
      return;
    }
    const minutes = Math.round(budgetMs / MINUTE_MS);
    const reason = `Run exceeded its ${minutes >= 1 ? `${minutes} minute` : `${budgetMs}ms`} watchdog limit`;
    this.expiredReason = reason;
    onExpire(reason);
    this.arm(graceMs, () => this.evict(reason));
  }

  private evict(expiredReason: string): void {
    const { graceMs, onEvict } = this.options;
    this.evictedRun = true;
    onEvict(`${expiredReason} and did not stop within ${Math.round(graceMs / 1000)}s of being aborted`);
  }
}

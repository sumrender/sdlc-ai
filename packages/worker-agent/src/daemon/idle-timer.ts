export interface IdleTimerOptions {
  timeoutMs: number;
  /** Consulted when arming; the timer is not started while the sandbox has work left. */
  isIdle: () => boolean;
  onIdle: () => void;
}

/** Fires `onIdle` once the sandbox has been without work for `timeoutMs`. */
export class IdleTimer {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: IdleTimerOptions) {}

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** (Re)starts the countdown if the sandbox is idle; call whenever work may have finished. */
  armIfIdle(): void {
    this.clear();
    if (!this.options.isIdle()) return;
    this.timer = setTimeout(this.options.onIdle, this.options.timeoutMs);
    this.timer.unref?.();
  }
}

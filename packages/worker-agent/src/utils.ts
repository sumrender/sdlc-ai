export interface SleepOptions {
  /** Allow the Node event loop to exit while this timer is pending. */
  unref?: boolean;
}

/**
 * Sleeps for `ms` milliseconds, resolving immediately if `signal` aborts.
 */
export function sleep(ms: number, signal?: AbortSignal, options?: SleepOptions): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (options?.unref) {
      timer.unref?.();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

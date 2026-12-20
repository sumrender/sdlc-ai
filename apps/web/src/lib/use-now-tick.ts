import { useEffect, useState } from "react";

/**
 * Returns the current timestamp in milliseconds (`Date.now()`) and refreshes it
 * every `intervalMs` while `enabled` is true. Useful for TTL countdowns and
 * elapsed-time displays without duplicating `setInterval` boilerplate.
 *
 * When `resetKey` changes (e.g. a preview's `expiresAt` after an extend), the
 * timestamp is refreshed immediately and the interval restarts.
 */
export function useNowTick(enabled: boolean, intervalMs: number, resetKey?: unknown): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [enabled, intervalMs, resetKey]);

  return nowMs;
}

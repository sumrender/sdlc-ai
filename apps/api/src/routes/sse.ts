import type { Context } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";

/** Interval between `ping` events on long-lived SSE responses. */
export const SSE_KEEPALIVE_MS = 15_000;

/**
 * Starts an SSE response with proxy buffering disabled (nginx/ALB honour
 * `X-Accel-Buffering: no`) so events flush immediately.
 */
export function streamSseResponse(c: Context, handler: (stream: SSEStreamingApi) => Promise<void>): Response {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, handler);
}

/** A one-shot latch that lets a keepalive loop wake immediately when the stream closes. */
export interface SseCloseLatch {
  readonly closed: Promise<void>;
  close(): void;
}

export function createSseCloseLatch(): SseCloseLatch {
  let resolveClosed: (() => void) | null = null;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  return {
    closed,
    close: () => resolveClosed?.(),
  };
}

/** Writes an empty `ping` event, swallowing write errors (the client may already be gone). */
export async function writeSsePing(stream: SSEStreamingApi): Promise<void> {
  await stream.writeSSE({ event: "ping", data: "" }).catch(() => undefined);
}

/**
 * Sends `ping` every `intervalMs` while `isOpen()` holds.
 *
 * With a `latch`, each wait races the latch against an unref'd timer, so the loop
 * returns as soon as the stream closes. Without one, it waits with `stream.sleep`.
 */
export async function keepSseAlive(
  stream: SSEStreamingApi,
  isOpen: () => boolean,
  options: { latch?: SseCloseLatch; intervalMs?: number } = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? SSE_KEEPALIVE_MS;
  const latch = options.latch;
  while (isOpen()) {
    if (latch) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        latch.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, intervalMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    } else {
      await stream.sleep(intervalMs);
    }
    if (isOpen()) await writeSsePing(stream);
  }
}

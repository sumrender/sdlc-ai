import { SseMessageSchema, type SseMessage } from "@sdlc-ai/shared";

/**
 * The subset of the browser EventSource the client relies on; injectable for
 * tests. The API names every SSE message after its kind (`event`,
 * `agent_output`), which the browser only delivers through `addEventListener`,
 * never through `onmessage`.
 */
export type EventSourceLike = Pick<EventSource, "readyState" | "onopen" | "onerror" | "close"> & {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
};

/** The named SSE messages the API sends that carry an `SseMessage` payload. */
export const SSE_MESSAGE_KINDS = [
  "event",
  "agent_output",
  "agent_usage",
  "agent_chat",
] as const satisfies readonly SseMessage["kind"][];

const CLOSED = 2;

export interface EventStreamHandlers {
  onMessage(message: SseMessage): void;
  /** Fired each time a connection is re-established after a drop; callers refetch to reconcile. */
  onReconnect(): void;
  onStatus?(status: EventStreamStatus): void;
}

export type EventStreamStatus = "connecting" | "open" | "reconnecting";

export interface EventStreamOptions {
  createSource?: (url: string) => EventSourceLike;
  retryDelayMs?: number;
}

const defaultCreateSource = (url: string): EventSourceLike => new EventSource(url, { withCredentials: true });

/**
 * Subscribes to the SSE endpoint, validates every message with the shared
 * schema, and keeps the connection alive: the browser retries on its own
 * while CONNECTING, and we open a fresh source when it gives up (CLOSED).
 * Returns a dispose function.
 */
export function connectEventStream(
  url: string,
  handlers: EventStreamHandlers,
  { createSource = defaultCreateSource, retryDelayMs = 2000 }: EventStreamOptions = {},
): () => void {
  let source: EventSourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let hasOpenedBefore = false;

  const status = (s: EventStreamStatus) => handlers.onStatus?.(s);

  function open() {
    if (disposed) return;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    status(hasOpenedBefore ? "reconnecting" : "connecting");
    const next = createSource(url);
    source = next;

    next.onopen = () => {
      if (disposed || source !== next) return;
      status("open");
      if (hasOpenedBefore) handlers.onReconnect();
      hasOpenedBefore = true;
    };

    const onNamedMessage = (e: MessageEvent) => {
      if (disposed || source !== next) return;
      const raw: unknown = e.data;
      if (typeof raw !== "string") return;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return;
      }
      const parsed = SseMessageSchema.safeParse(json);
      if (parsed.success) handlers.onMessage(parsed.data);
    };
    for (const kind of SSE_MESSAGE_KINDS) next.addEventListener(kind, onNamedMessage);

    next.onerror = () => {
      if (disposed || source !== next) return;
      status("reconnecting");
      if (next.readyState === CLOSED) {
        source = null;
        next.close();
        if (retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            open();
          }, retryDelayMs);
        }
      }
    };
  }

  open();

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const active = source;
    source = null;
    if (active) {
      active.onopen = null;
      active.onerror = null;
      active.close();
    }
  };
}

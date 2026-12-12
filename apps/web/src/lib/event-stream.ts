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

export interface EventStreamHandlers {
  onMessage(message: SseMessage): void;
  /** Fired each time a connection is re-established after a drop; callers refetch to reconcile. */
  onReconnect(): void;
  onStatus?(status: EventStreamStatus): void;
}

/**
 * `closed` is terminal: the stream stopped for good because the session
 * expired or the subscribed resource no longer exists.
 */
export type EventStreamStatus = "connecting" | "open" | "reconnecting" | "closed";

/**
 * What a reconnect probe learned. EventSource never exposes the HTTP status,
 * so before reopening we ask a cheap authenticated endpoint why it failed.
 * - `ok`: the session and resource are fine, reconnect now.
 * - `retry`: could not tell (network down, 5xx); back off and probe again.
 * - `fatal`: 401/403/404; stop permanently.
 */
export type StreamProbeResult = "ok" | "retry" | "fatal";

/** Tab-visibility seam; injectable for tests. */
export interface VisibilitySource {
  isHidden(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface EventStreamOptions {
  createSource?: (url: string) => EventSourceLike;
  /** First reconnect delay; doubles per consecutive failure up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** Runs before every reconnect attempt (never before the first connect). */
  probe?: () => Promise<StreamProbeResult>;
  visibility?: VisibilitySource;
  /** Jitter source in [0, 1); injectable for tests. */
  random?: () => number;
}

const defaultCreateSource = (url: string): EventSourceLike => new EventSource(url, { withCredentials: true });

export const documentVisibility: VisibilitySource = {
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  subscribe: (listener) => {
    if (typeof document === "undefined") return () => {};
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

export const DEFAULT_RETRY_DELAY_MS = 1000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;

/**
 * Exponential backoff with "equal jitter": half of the capped exponential
 * delay is fixed and half is random, so tabs that dropped together do not
 * reconnect together. `attempt` is 0 for the first retry.
 */
export function reconnectDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(attempt, 0), 30);
  const capped = Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.round(capped / 2 + (capped / 2) * random());
}

/** Maps an HTTP status from a probe request onto a reconnect decision. */
export function probeResultForStatus(status: number): StreamProbeResult {
  if (status === 401 || status === 403 || status === 404 || status === 410) return "fatal";
  return "retry";
}

function errorStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null || !("status" in err)) return null;
  return typeof err.status === "number" ? err.status : null;
}

/**
 * Builds a reconnect probe from a lightweight authenticated request (the API
 * client's errors carry the HTTP `status`). Resolving means `ok`; 401/403/404
 * mean `fatal`; anything else (offline, 5xx) means `retry`.
 */
export function probeWith(request: () => Promise<unknown>): () => Promise<StreamProbeResult> {
  return async () => {
    try {
      await request();
      return "ok";
    } catch (err) {
      const status = errorStatus(err);
      return status === null ? "retry" : probeResultForStatus(status);
    }
  };
}

export interface SseStreamHandlers {
  /** Raw `data` handlers keyed by SSE event name. */
  events: Readonly<Record<string, (data: string) => void>>;
  /** Fired on every successful open; `reconnected` is false only for the first. */
  onOpen?(info: { reconnected: boolean }): void;
  onStatus?(status: EventStreamStatus): void;
}

/**
 * Subscribes to the SSE endpoint, validates every message with the shared
 * schema, and keeps the connection alive (see `connectSseStream`). Returns a
 * dispose function.
 */
export function connectEventStream(
  url: string,
  handlers: EventStreamHandlers,
  options: EventStreamOptions = {},
): () => void {
  const onNamedMessage = (raw: string) => {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = SseMessageSchema.safeParse(json);
    if (parsed.success) handlers.onMessage(parsed.data);
  };
  const events: Record<string, (data: string) => void> = {};
  for (const kind of SSE_MESSAGE_KINDS) events[kind] = onNamedMessage;

  return connectSseStream(
    url,
    {
      events,
      onOpen: ({ reconnected }) => {
        if (reconnected) handlers.onReconnect();
      },
      onStatus: handlers.onStatus,
    },
    options,
  );
}

/**
 * Keeps one SSE connection alive. Every failure closes the source and
 * reconnects under our own control: exponential backoff with jitter and a
 * cap, no attempts while the tab is hidden, and a `probe` before each attempt
 * so an expired session or deleted resource ends the stream (`closed`)
 * instead of retrying forever. Returns a dispose function.
 */
export function connectSseStream(
  url: string,
  handlers: SseStreamHandlers,
  {
    createSource = defaultCreateSource,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
    probe,
    visibility = documentVisibility,
    random = Math.random,
  }: EventStreamOptions = {},
): () => void {
  let source: EventSourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let stopped = false;
  let hasOpenedBefore = false;
  let failures = 0;
  /** A reconnect is due but was deferred because the tab is hidden. */
  let pendingWhileHidden = false;
  let probing = false;

  const status = (s: EventStreamStatus) => handlers.onStatus?.(s);
  const active = () => !disposed && !stopped;

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function closeSource() {
    const current = source;
    source = null;
    if (current) {
      current.onopen = null;
      current.onerror = null;
      current.close();
    }
  }

  function stop() {
    if (!active()) return;
    stopped = true;
    clearRetryTimer();
    closeSource();
    unsubscribeVisibility();
    status("closed");
  }

  function scheduleReconnect() {
    if (!active() || retryTimer !== null) return;
    const delay = reconnectDelayMs(failures, retryDelayMs, maxRetryDelayMs, random);
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attemptReconnect();
    }, delay);
  }

  async function attemptReconnect() {
    if (!active() || probing) return;
    if (visibility.isHidden()) {
      pendingWhileHidden = true;
      return;
    }
    pendingWhileHidden = false;
    if (probe) {
      probing = true;
      let result: StreamProbeResult;
      try {
        result = await probe();
      } catch {
        result = "retry";
      } finally {
        probing = false;
      }
      if (!active()) return;
      if (result === "fatal") {
        stop();
        return;
      }
      if (result === "retry") {
        scheduleReconnect();
        return;
      }
    }
    open();
  }

  function open() {
    if (!active()) return;
    clearRetryTimer();
    status(hasOpenedBefore || failures > 0 ? "reconnecting" : "connecting");
    const next = createSource(url);
    source = next;

    next.onopen = () => {
      if (!active() || source !== next) return;
      failures = 0;
      status("open");
      const reconnected = hasOpenedBefore;
      hasOpenedBefore = true;
      handlers.onOpen?.({ reconnected });
    };

    for (const [name, handle] of Object.entries(handlers.events)) {
      next.addEventListener(name, (e: MessageEvent) => {
        if (!active() || source !== next) return;
        const raw: unknown = e.data;
        if (typeof raw === "string") handle(raw);
      });
    }

    next.onerror = () => {
      if (!active() || source !== next) return;
      // Take over from the browser's own fixed-interval retry so the backoff,
      // visibility pause and probe apply to every kind of failure.
      closeSource();
      status("reconnecting");
      scheduleReconnect();
    };
  }

  const unsubscribeVisibility = visibility.subscribe(() => {
    if (!active() || visibility.isHidden() || !pendingWhileHidden) return;
    void attemptReconnect();
  });

  open();

  return () => {
    if (disposed) return;
    disposed = true;
    clearRetryTimer();
    closeSource();
    unsubscribeVisibility();
  };
}

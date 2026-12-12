import type http from "node:http";
import type { Duplex } from "node:stream";

export interface DrainResult {
  /** True when every in-flight request finished before the timeout. */
  drained: boolean;
  /** Requests still running when the timeout hit (their connections were then destroyed). */
  abandoned: number;
  /** Long-lived streams (SSE, preview proxy, upgraded sockets) that were closed rather than awaited. */
  closedLongLived: number;
}

interface TrackedRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  longLived: boolean;
}

function headerValueFromWriteHeadArgs(args: readonly unknown[], name: string): string | null {
  // writeHead(status[, statusMessage][, headers]) — headers may be an object,
  // a flat [k, v, k, v] array or an array of [k, v] pairs.
  const headers = args.find((arg, idx) => idx > 0 && typeof arg === "object" && arg !== null);
  if (!headers) return null;
  if (Array.isArray(headers)) {
    const flat: unknown[] = headers.every((h) => Array.isArray(h)) ? headers.flat() : headers;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (typeof flat[i] === "string" && (flat[i] as string).toLowerCase() === name) {
        return String(flat[i + 1]);
      }
    }
    return null;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value.join(", ") : String(value);
  }
  return null;
}

/**
 * Tracks in-flight HTTP requests so shutdown can wait for ordinary handlers to
 * finish (bounded) while immediately closing connections that never end on
 * their own: server-sent event streams, proxied preview traffic and upgraded
 * (WebSocket) sockets. Clients of those reconnect to the replacement task.
 */
export class ConnectionDrainer {
  private readonly requests = new Set<TrackedRequest>();
  private readonly upgradedSockets = new Set<Duplex>();
  private server: http.Server | null = null;
  private closing = false;

  get inFlight(): number {
    return this.requests.size;
  }

  get isClosing(): boolean {
    return this.closing;
  }

  /** Registers a request; `longLived` marks connections that must be closed, not awaited. */
  track(req: http.IncomingMessage, res: http.ServerResponse, options: { longLived?: boolean } = {}): void {
    const entry: TrackedRequest = { req, res, longLived: options.longLived === true };
    this.requests.add(entry);
    if (!entry.longLived && (req.method ?? "GET").toUpperCase() === "GET") {
      // Headers handed straight to writeHead() are invisible to getHeader(), so
      // observe them here to recognise server-sent event streams.
      const originalWriteHead = res.writeHead;
      const patched = function (this: http.ServerResponse, ...args: unknown[]): http.ServerResponse {
        const contentType =
          headerValueFromWriteHeadArgs(args, "content-type") ?? String(res.getHeader("content-type") ?? "");
        if (contentType.toLowerCase().includes("text/event-stream")) {
          entry.longLived = true;
        }
        return Reflect.apply(originalWriteHead, this, args) as http.ServerResponse;
      };
      res.writeHead = patched as typeof res.writeHead;
    }
    if (this.closing && !res.headersSent) {
      // Tell keep-alive clients not to reuse this connection for another request.
      res.setHeader("Connection", "close");
    }
    res.once("close", () => {
      this.requests.delete(entry);
      if (this.closing) {
        // The connection just went idle: release it so `server.close()` can complete.
        setImmediate(() => this.server?.closeIdleConnections());
      }
    });
  }

  trackUpgrade(socket: Duplex): void {
    this.upgradedSockets.add(socket);
    socket.once("close", () => this.upgradedSockets.delete(socket));
  }

  private static isLongLived(entry: TrackedRequest): boolean {
    return entry.longLived;
  }

  private closeLongLived(): number {
    let closed = 0;
    for (const entry of [...this.requests]) {
      if (ConnectionDrainer.isLongLived(entry)) {
        this.requests.delete(entry);
        entry.res.destroy();
        entry.req.socket?.destroy();
        closed += 1;
      }
    }
    for (const socket of [...this.upgradedSockets]) {
      this.upgradedSockets.delete(socket);
      socket.destroy();
      closed += 1;
    }
    return closed;
  }

  /**
   * Stops accepting connections, closes long-lived streams, then waits up to
   * `timeoutMs` for the remaining in-flight requests before force-closing.
   */
  async drain(server: http.Server, timeoutMs: number, pollMs = 50): Promise<DrainResult> {
    this.server = server;
    this.closing = true;

    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    closed.catch(() => undefined);

    let closedLongLived = this.closeLongLived();
    server.closeIdleConnections();

    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.requests.size > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
      // A request may only reveal itself as an event stream once its headers are set.
      closedLongLived += this.closeLongLived();
    }

    const abandoned = this.requests.size;
    server.closeAllConnections();
    await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
    return { drained: abandoned === 0, abandoned, closedLongLived };
  }
}

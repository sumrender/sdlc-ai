import { SandboxTokenRefreshResponseSchema } from "@sdlc-ai/shared";
import type { RunTokenRefreshResult } from "./client.js";

export type SandboxTokenRefreshOutcome = "ok" | "refused" | "unavailable";

export interface TokenRefresherOptions {
  initialSandboxToken: string;
  tokenRefreshUrl: string;
  runTokenRefreshUrlTemplate: string;
  intervalMs: number;
  retryMs: number;
  fetchImpl: typeof globalThis.fetch;
}

export function buildRunUrlTemplate(template: string, runId: string): string {
  return template.replace(":runId", encodeURIComponent(runId));
}

/**
 * Manages the daemon's sandbox JWT refresh loop and per-run JWT refresh timers.
 * A failed refresh while the control plane is unreachable retries on `retryMs`
 * so 1h tokens do not silently expire during brief outages.
 */
export class TokenRefresher {
  private sandboxToken: string;
  private readonly tokenRefreshUrl: string;
  private readonly runTokenRefreshUrlTemplate: string;
  private readonly intervalMs: number;
  private readonly retryMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private sandboxTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightSandboxRefresh: Promise<SandboxTokenRefreshOutcome> | null = null;
  private stopped = false;

  constructor(options: TokenRefresherOptions) {
    this.sandboxToken = options.initialSandboxToken;
    this.tokenRefreshUrl = options.tokenRefreshUrl;
    this.runTokenRefreshUrlTemplate = options.runTokenRefreshUrlTemplate;
    this.intervalMs = options.intervalMs;
    this.retryMs = Math.min(options.retryMs, options.intervalMs);
    this.fetchImpl = options.fetchImpl;
  }

  getSandboxToken(): string {
    return this.sandboxToken;
  }

  /**
   * Refreshes the sandbox token. Concurrent callers (the scheduled loop, a 401 on the READY POST or
   * the control stream, a run-token refresh) share one in-flight request, so the same old token is
   * never presented twice.
   */
  refreshSandboxTokenOnce(): Promise<SandboxTokenRefreshOutcome> {
    this.inFlightSandboxRefresh ??= this.performSandboxRefresh().finally(() => {
      this.inFlightSandboxRefresh = null;
    });
    return this.inFlightSandboxRefresh;
  }

  private async performSandboxRefresh(): Promise<SandboxTokenRefreshOutcome> {
    try {
      const res = await this.fetchImpl(this.tokenRefreshUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.sandboxToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return res.status === 401 || res.status === 403 || res.status === 404 ? "refused" : "unavailable";
      }
      const parsed = SandboxTokenRefreshResponseSchema.safeParse(await res.json());
      if (parsed.success) {
        this.sandboxToken = parsed.data.token;
        return "ok";
      }
      return "unavailable";
    } catch {
      // Transient refresh failure (control plane restarting); retried shortly.
      return "unavailable";
    }
  }

  startSandboxRefreshLoop(): void {
    this.scheduleSandboxRefresh(this.intervalMs);
  }

  private scheduleSandboxRefresh(delayMs: number): void {
    if (this.stopped) return;
    if (this.sandboxTimer) {
      clearTimeout(this.sandboxTimer);
      this.sandboxTimer = null;
    }
    this.sandboxTimer = setTimeout(() => {
      this.sandboxTimer = null;
      void this.refreshSandboxTokenOnce().then((result) => {
        this.scheduleSandboxRefresh(result === "unavailable" ? this.retryMs : this.intervalMs);
      });
    }, delayMs);
    this.sandboxTimer.unref?.();
  }

  /** Mints a fresh run token through the sandbox-scoped refresh route. */
  async requestRunToken(runId: string): Promise<RunTokenRefreshResult> {
    const refreshUrl = buildRunUrlTemplate(this.runTokenRefreshUrlTemplate, runId);
    const call = (): Promise<Response> =>
      this.fetchImpl(refreshUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.sandboxToken}` },
        signal: AbortSignal.timeout(10_000),
      });
    try {
      let res = await call();
      if (res.status === 401) {
        // The sandbox token itself may have expired during an outage.
        if ((await this.refreshSandboxTokenOnce()) !== "ok") return { kind: "unavailable" };
        res = await call();
      }
      if (res.ok) {
        const parsed = SandboxTokenRefreshResponseSchema.safeParse(await res.json());
        return parsed.success ? { kind: "refreshed", token: parsed.data.token } : { kind: "unavailable" };
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { kind: "rejected" };
      }
      return { kind: "unavailable" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  /** Starts a self-rescheduling refresh loop for a single active run. Returns a stop callback. */
  startRunRefresh(runId: string, onRefreshed: (token: string) => void): () => void {
    let runStopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = (delayMs: number): void => {
      if (runStopped || this.stopped) return;
      timer = setTimeout(() => {
        timer = null;
        void this.requestRunToken(runId).then((result) => {
          if (runStopped || this.stopped) return;
          if (result.kind === "refreshed") {
            onRefreshed(result.token);
          }
          schedule(result.kind === "unavailable" ? this.retryMs : this.intervalMs);
        });
      }, delayMs);
      timer.unref?.();
    };

    schedule(this.intervalMs);

    return () => {
      runStopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }

  stop(): void {
    this.stopped = true;
    if (this.sandboxTimer) {
      clearTimeout(this.sandboxTimer);
      this.sandboxTimer = null;
    }
  }
}

import {
  SandboxCommandSchema,
  SandboxHeartbeatPayloadSchema,
  type SandboxCommand,
  type SandboxHeartbeatPayload,
  type SandboxReadyPayload,
} from "@sdlc-ai/shared";
import type { LogFn } from "../client.js";
import { readSseStream } from "../sse-stream.js";
import type { TokenRefresher } from "../token-refresher.js";
import { sleep } from "../utils.js";

const READY_MAX_ATTEMPTS = 5;
const READY_RETRY_BASE_MS = 250;

export interface ControlPlaneLinkOptions {
  tokenRefresher: TokenRefresher;
  fetchImpl: typeof globalThis.fetch;
  /** Aborted when the daemon starts shutting down. */
  shutdownSignal: AbortSignal;
  log: LogFn;
}

/** The sandbox-scoped channel to the control plane: READY, heartbeats and the command stream. */
export class ControlPlaneLink {
  constructor(private readonly options: ControlPlaneLinkOptions) {}

  private postJson(url: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const { fetchImpl, tokenRefresher } = this.options;
    return fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenRefresher.getSandboxToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
  }

  /** Announces the sandbox as ready, retrying transient failures. Gives up with a log line, never throws. */
  async postReady(readyUrl: string, payload: SandboxReadyPayload): Promise<void> {
    const { tokenRefresher, shutdownSignal, log } = this.options;
    let lastErr: string | null = null;
    for (let attempt = 1; attempt <= READY_MAX_ATTEMPTS; attempt += 1) {
      if (shutdownSignal.aborted) break;
      try {
        const res = await this.postJson(
          readyUrl,
          payload,
          AbortSignal.any([AbortSignal.timeout(10_000), shutdownSignal]),
        );
        if (res.ok) {
          lastErr = null;
          break;
        }
        // Release the connection before retrying.
        await res.body?.cancel().catch(() => undefined);
        if (res.status === 401) {
          await tokenRefresher.refreshSandboxTokenOnce();
        }
        lastErr = `HTTP ${res.status}`;
        if (res.status < 500 && res.status !== 401 && res.status !== 429) {
          break;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      if (attempt < READY_MAX_ATTEMPTS && !shutdownSignal.aborted) {
        await sleep(READY_RETRY_BASE_MS * 2 ** (attempt - 1), shutdownSignal);
      }
    }
    if (lastErr !== null) {
      log(`POST ready failed: ${lastErr}`, "stderr");
    }
  }

  /** Sends a best-effort heartbeat every `intervalMs` until shutdown. Returns a stop callback. */
  startHeartbeat(
    heartbeatUrl: string,
    intervalMs: number,
    getPayload: () => SandboxHeartbeatPayload,
  ): () => void {
    const timer = setInterval(() => {
      if (this.options.shutdownSignal.aborted) return;
      const payload = SandboxHeartbeatPayloadSchema.parse(getPayload());
      void this.postJson(heartbeatUrl, payload, AbortSignal.timeout(8_000)).catch(() => undefined);
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** Holds the persistent outbound SSE command stream open, reconnecting with backoff, until shutdown. */
  async streamCommands(streamUrl: string, onCommand: (cmd: SandboxCommand) => void): Promise<void> {
    const { tokenRefresher, fetchImpl, shutdownSignal, log } = this.options;
    let attempt = 0;
    while (!shutdownSignal.aborted) {
      try {
        const res = await fetchImpl(streamUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${tokenRefresher.getSandboxToken()}`,
            Accept: "text/event-stream",
          },
          signal: shutdownSignal,
        });
        if (res.status === 401) {
          log("Sandbox stream returned HTTP 401; refreshing sandbox token", "stderr");
          await tokenRefresher.refreshSandboxTokenOnce();
          throw new Error("Sandbox stream failed (401)");
        }
        if (!res.ok || !res.body) {
          throw new Error(`Sandbox stream failed (${res.status})`);
        }
        attempt = 0;
        await readSseStream(
          res.body,
          (data) => {
            const cmd = parseSandboxCommand(data);
            if (cmd) onCommand(cmd);
          },
          { signal: shutdownSignal },
        );
      } catch (err) {
        if (shutdownSignal.aborted) break;
        log(
          `Sandbox stream error (attempt ${attempt + 1}): ${err instanceof Error ? err.message : String(err)}`,
          "stderr",
        );
      }

      if (shutdownSignal.aborted) break;
      attempt += 1;
      await sleep(Math.min(5000, 200 * 2 ** Math.min(attempt, 4)), shutdownSignal);
    }
  }
}

/** Parses one command frame; malformed or unknown commands are ignored. */
function parseSandboxCommand(rawJson: string): SandboxCommand | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const parsed = SandboxCommandSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

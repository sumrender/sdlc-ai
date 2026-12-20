import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { StageKind } from "@sdlc-ai/shared";

export interface ActiveProxyRun {
  runId: string;
  stageKind: StageKind;
  runToken: string;
  allowedMcpServers: ReadonlySet<string>;
  /**
   * Whether this run drives an agent session. Runs that never call an LLM
   * (PREVIEW, VERIFY, command gates) are ignored when attributing LLM traffic,
   * so a long-lived preview no longer pushes an agent run onto the sandbox token.
   * Defaults to true.
   */
  usesLlm?: boolean;
}

export interface LocalProxyOptions {
  llmProxyUrl: string;
  mcpProxyUrl?: string;
  /**
   * Shared sandbox token, used only when a request cannot be attributed to a
   * single run. Omit it (one-shot worker) to refuse unattributable requests.
   */
  getSandboxToken?: () => string;
  fetchImpl?: typeof globalThis.fetch;
}

/** Header OpenCode attaches to provider requests to identify the originating session. */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

type UpstreamAuth = { token: string; stageKindHeader?: StageKind };

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function constantTimeTokenMatch(headerVal: string | undefined, expectedKey: string): boolean {
  if (!headerVal) return false;
  const prefix = "Bearer ";
  const token = headerVal.startsWith(prefix) ? headerVal.slice(prefix.length).trim() : headerVal.trim();
  return timingSafeEqualStrings(token, expectedKey);
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "authorization",
]);

/**
 * Localhost HTTP reverse proxy embedded in the persistent worker daemon.
 *
 * `opencode serve` points its provider baseURLs and remote MCP URLs here with a
 * static daemon-local API key (`localApiKey`), while `LocalProxy` injects the
 * freshest upstream run or sandbox JWT on every request so 1h token refreshes
 * never break long-lived `opencode serve` processes.
 */
export class LocalProxy {
  readonly localApiKey: string;
  private readonly llmProxyUrl: string;
  private readonly mcpProxyUrl?: string;
  private readonly getSandboxToken?: () => string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly activeRuns = new Map<string, ActiveProxyRun>();
  /** OpenCode session id -> run id, so concurrent sessions are metered against their own run. */
  private readonly sessionRuns = new Map<string, string>();
  private server: http.Server | null = null;
  private listenPort = 0;

  constructor(options: LocalProxyOptions) {
    this.localApiKey = randomBytes(24).toString("hex");
    this.llmProxyUrl = options.llmProxyUrl.replace(/\/+$/, "");
    this.mcpProxyUrl = options.mcpProxyUrl?.replace(/\/+$/, "");
    this.getSandboxToken = options.getSandboxToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get port(): number {
    return this.listenPort;
  }

  get llmBaseUrl(): string {
    return `http://127.0.0.1:${this.listenPort}/llm`;
  }

  /**
   * Run-pinned LLM base URL. Requests on this path are always sent upstream with
   * that run's token (and refused once the run is no longer registered).
   */
  llmBaseUrlForRun(runId: string): string {
    return `${this.llmBaseUrl}/run/${encodeURIComponent(runId)}`;
  }

  get mcpBaseUrl(): string {
    return `http://127.0.0.1:${this.listenPort}/mcp`;
  }

  /** Associates an OpenCode session with the run that owns it. */
  bindSession(runId: string, sessionId: string): void {
    if (!sessionId || !this.activeRuns.has(runId)) return;
    this.sessionRuns.set(sessionId, runId);
  }

  registerRun(run: ActiveProxyRun): void {
    this.activeRuns.set(run.runId, run);
  }

  updateRunToken(runId: string, runToken: string): void {
    const existing = this.activeRuns.get(runId);
    if (existing) {
      this.activeRuns.set(runId, { ...existing, runToken });
    }
  }

  unregisterRun(runId: string): void {
    this.activeRuns.delete(runId);
    for (const [sessionId, owner] of this.sessionRuns) {
      if (owner === runId) this.sessionRuns.delete(sessionId);
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.listenPort;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        // The caller is the sandboxed agent: keep internals (token providers, upstream URLs) out of
        // the response and leave the detail in the worker log instead.
        console.error("[local-proxy] request handling failed:", err instanceof Error ? err.message : String(err));
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Local proxy internal error" }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("LocalProxy failed to bind an ephemeral port");
    }
    this.listenPort = addr.port;
    return this.listenPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listenPort = 0;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const xApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
    const xGoogKey = typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined;
    return (
      constantTimeTokenMatch(auth, this.localApiKey) ||
      (xApiKey !== undefined && timingSafeEqualStrings(xApiKey, this.localApiKey)) ||
      (xGoogKey !== undefined && timingSafeEqualStrings(xGoogKey, this.localApiKey))
    );
  }

  private runForSession(sessionId: string | undefined): ActiveProxyRun | null {
    if (!sessionId) return null;
    const runId = this.sessionRuns.get(sessionId);
    return runId ? (this.activeRuns.get(runId) ?? null) : null;
  }

  private sandboxFallback(stageKind: StageKind | undefined): UpstreamAuth | null {
    if (!this.getSandboxToken) return null;
    return {
      token: this.getSandboxToken(),
      ...(stageKind ? { stageKindHeader: stageKind } : {}),
    };
  }

  /**
   * Picks the upstream credential for an LLM request. The control plane only
   * meters run-token traffic, so the run token is used whenever the request can
   * be attributed to one run:
   *   1. run-pinned path (`/llm/run/<runId>/...`) - authoritative, never falls back;
   *   2. the OpenCode session header, when it names a session bound to a run;
   *   3. exactly one registered run that uses an LLM.
   * Only when none of these identify a run is the shared sandbox token used.
   */
  private resolveAuthForLlm(
    pinnedRunId: string | undefined,
    sessionId: string | undefined,
  ): UpstreamAuth | null {
    if (pinnedRunId !== undefined) {
      const pinned = this.activeRuns.get(pinnedRunId);
      return pinned ? { token: pinned.runToken } : null;
    }
    const bySession = this.runForSession(sessionId);
    if (bySession) return { token: bySession.runToken };

    const llmRuns = [...this.activeRuns.values()].filter((r) => r.usesLlm !== false);
    if (llmRuns.length === 1 && llmRuns[0]) {
      return { token: llmRuns[0].runToken };
    }
    // Several concurrent agent sessions (e.g. parallel AGENT_REVIEW) that could not
    // be told apart, or an idle call: use the sandbox token rather than misattribute.
    return this.sandboxFallback(llmRuns[0]?.stageKind ?? this.activeRuns.values().next().value?.stageKind);
  }

  private resolveAuthForMcp(
    serverId: string,
    sessionId: string | undefined,
  ): { allowed: false } | { allowed: true; auth: UpstreamAuth | null } {
    const matching = [...this.activeRuns.values()].filter((r) => r.allowedMcpServers.has(serverId));
    if (matching.length === 0) {
      return { allowed: false };
    }
    const bySession = this.runForSession(sessionId);
    if (bySession && bySession.allowedMcpServers.has(serverId)) {
      return { allowed: true, auth: { token: bySession.runToken } };
    }
    if (matching.length === 1 && matching[0]) {
      return { allowed: true, auth: { token: matching[0].runToken } };
    }
    return { allowed: true, auth: this.sandboxFallback(matching[0]?.stageKind) };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized local proxy request" }));
      return;
    }

    const reqUrl = req.url ?? "/";
    let targetBase: string | null = null;
    let suffixPath = "";
    let upstreamAuth: UpstreamAuth | null = null;
    const rawSession = req.headers[OPENCODE_SESSION_HEADER];
    const sessionId = typeof rawSession === "string" && rawSession.length > 0 ? rawSession : undefined;

    if (reqUrl.startsWith("/llm/")) {
      const rest = reqUrl.slice("/llm/".length);
      if (rest.startsWith("run/")) {
        const afterRun = rest.slice("run/".length);
        const slashIdx = afterRun.indexOf("/");
        if (slashIdx <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing provider path after runId" }));
          return;
        }
        let runId: string;
        try {
          runId = decodeURIComponent(afterRun.slice(0, slashIdx));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Malformed runId in local proxy path" }));
          return;
        }
        suffixPath = afterRun.slice(slashIdx + 1);
        upstreamAuth = this.resolveAuthForLlm(runId, sessionId);
        if (!upstreamAuth) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Run is not active on this worker" }));
          return;
        }
      } else {
        suffixPath = rest;
        upstreamAuth = this.resolveAuthForLlm(undefined, sessionId);
        if (!upstreamAuth) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "LLM request could not be attributed to an active run" }));
          return;
        }
      }
      targetBase = this.llmProxyUrl;
    } else if (reqUrl.startsWith("/mcp/")) {
      if (!this.mcpProxyUrl) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "MCP proxy URL is not configured" }));
        return;
      }
      const rest = reqUrl.slice("/mcp/".length);
      const qIdx = rest.indexOf("?");
      const pathOnly = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
      const slashIdx = pathOnly.indexOf("/");
      const rawServerId = slashIdx >= 0 ? pathOnly.slice(0, slashIdx) : pathOnly;
      let serverId: string;
      try {
        serverId = decodeURIComponent(rawServerId);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Malformed MCP server id in local proxy path" }));
        return;
      }
      const mcpAuth = this.resolveAuthForMcp(serverId, sessionId);
      if (!mcpAuth.allowed || !mcpAuth.auth) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `MCP server "${serverId}" is not allowed for the active stage` }));
        return;
      }
      targetBase = this.mcpProxyUrl;
      suffixPath = rest;
      upstreamAuth = mcpAuth.auth;
    } else {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown local proxy route" }));
      return;
    }

    const upstreamUrl = `${targetBase}/${suffixPath.replace(/^\/+/, "")}`;
    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === "x-api-key" || lower === "x-goog-api-key") {
        continue;
      }
      headers.set(key, Array.isArray(val) ? val.join(", ") : val);
    }
    headers.set("authorization", `Bearer ${upstreamAuth.token}`);
    if (upstreamAuth.stageKindHeader) {
      headers.set("x-sdlc-stage-kind", upstreamAuth.stageKindHeader);
    }

    const method = (req.method ?? "GET").toUpperCase();
    const body = method !== "GET" && method !== "HEAD" ? await readRequestBody(req) : undefined;
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const upstreamRes = await this.fetchImpl(upstreamUrl, {
        method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
        signal: ac.signal,
      });

      const respHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection" || lower === "keep-alive") return;
        respHeaders[key] = val;
      });
      res.writeHead(upstreamRes.status, respHeaders);

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const reader = upstreamRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.writableEnded || res.destroyed) {
          await reader.cancel().catch(() => undefined);
          break;
        }
        res.write(value);
      }
      if (!res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

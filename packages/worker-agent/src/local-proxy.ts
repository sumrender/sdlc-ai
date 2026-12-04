import { randomBytes } from "node:crypto";
import http from "node:http";
import type { StageKind } from "@sdlc-ai/shared";

export interface ActiveProxyRun {
  runId: string;
  stageKind: StageKind;
  runToken: string;
  allowedMcpServers: ReadonlySet<string>;
}

export interface LocalProxyOptions {
  llmProxyUrl: string;
  mcpProxyUrl?: string;
  getSandboxToken: () => string;
  fetchImpl?: typeof globalThis.fetch;
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function constantTimeTokenMatch(headerVal: string | undefined, expectedKey: string): boolean {
  if (!headerVal) return false;
  const prefix = "Bearer ";
  const token = headerVal.startsWith(prefix) ? headerVal.slice(prefix.length).trim() : headerVal.trim();
  return token === expectedKey;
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
  private readonly getSandboxToken: () => string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly activeRuns = new Map<string, ActiveProxyRun>();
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

  get mcpBaseUrl(): string {
    return `http://127.0.0.1:${this.listenPort}/mcp`;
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
  }

  async start(): Promise<number> {
    if (this.server) return this.listenPort;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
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
      xApiKey === this.localApiKey ||
      xGoogKey === this.localApiKey
    );
  }

  private resolveAuthForLlm(explicitRunId?: string): { token: string; stageKindHeader?: StageKind } {
    if (explicitRunId) {
      const run = this.activeRuns.get(explicitRunId);
      if (run) return { token: run.runToken };
    }
    if (this.activeRuns.size === 1) {
      const only = this.activeRuns.values().next().value;
      if (only) return { token: only.runToken };
    }
    // Multiple concurrent sessions (e.g. parallel AGENT_REVIEW) or idle call:
    // use the sandbox token so the API proxy does not misattribute usage to one reviewer.
    const firstStage = this.activeRuns.values().next().value?.stageKind;
    return {
      token: this.getSandboxToken(),
      ...(firstStage ? { stageKindHeader: firstStage } : {}),
    };
  }

  private resolveAuthForMcp(serverId: string): { allowed: boolean; token: string; stageKindHeader?: StageKind } {
    const matching = [...this.activeRuns.values()].filter((r) => r.allowedMcpServers.has(serverId));
    if (matching.length === 0) {
      return { allowed: false, token: "" };
    }
    if (this.activeRuns.size === 1 && matching[0]) {
      return { allowed: true, token: matching[0].runToken };
    }
    return {
      allowed: true,
      token: this.getSandboxToken(),
      stageKindHeader: matching[0]?.stageKind,
    };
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
    let upstreamToken = "";
    let stageKindHeader: StageKind | undefined;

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
        const runId = decodeURIComponent(afterRun.slice(0, slashIdx));
        suffixPath = afterRun.slice(slashIdx + 1);
        const auth = this.resolveAuthForLlm(runId);
        upstreamToken = auth.token;
        stageKindHeader = auth.stageKindHeader;
      } else {
        suffixPath = rest;
        const auth = this.resolveAuthForLlm();
        upstreamToken = auth.token;
        stageKindHeader = auth.stageKindHeader;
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
      const serverId = decodeURIComponent(rawServerId);
      const mcpAuth = this.resolveAuthForMcp(serverId);
      if (!mcpAuth.allowed) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `MCP server "${serverId}" is not allowed for the active stage` }));
        return;
      }
      targetBase = this.mcpProxyUrl;
      suffixPath = rest;
      upstreamToken = mcpAuth.token;
      stageKindHeader = mcpAuth.stageKindHeader;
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
    headers.set("authorization", `Bearer ${upstreamToken}`);
    if (stageKindHeader) {
      headers.set("x-sdlc-stage-kind", stageKindHeader);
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

import {
  redactSecrets,
  resolveEnvTemplate,
  type McpServerTestResult,
  type McpStageKind,
  type ProjectConfigV3,
  type RunKind,
  type RunSpec,
  type StageKind,
} from "@sdlc-ai/shared";
import { HttpError } from "../errors.js";
import { safeFetch } from "../security/safe-fetch.js";
import {
  assertSafeOutboundUrl,
  assertSafeOutboundUrlLiteral,
  type OutboundDnsLookupFn,
  type OutboundUrlOptions,
} from "../security/outbound-url.js";

export interface ResolvedMcpServer {
  id: string;
  name?: string;
  url: string;
  headers: Record<string, string>;
  secretsToRedact: string[];
  stages: readonly McpStageKind[];
  allowedTools?: readonly string[];
  timeoutMs: number;
  enabled: boolean;
}

export function assertSafeMcpUpstreamUrl(rawUrl: string): URL {
  return assertSafeOutboundUrlLiteral(rawUrl);
}

export async function assertSafeMcpUpstreamAddress(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<URL> {
  return assertSafeOutboundUrl(rawUrl, options);
}

function extractSecretName(ref: string): string {
  const trimmed = ref.trim();
  const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
  return match?.[1] ?? trimmed;
}

export function resolveConfiguredMcpServer(
  serverId: string,
  config: ProjectConfigV3 | null,
  decryptedSecrets: Record<string, string>,
): ResolvedMcpServer | null {
  const entry = config?.agent.mcpServers.find((s) => s.id === serverId);
  if (!entry || entry.type !== "remote") return null;

  assertSafeMcpUpstreamUrl(entry.url);

  const secretsToRedact: string[] = [];
  const headers: Record<string, string> = {};

  for (const [k, rawVal] of Object.entries(entry.headers)) {
    let resolvedVal: string;
    try {
      resolvedVal = resolveEnvTemplate(rawVal, decryptedSecrets, { throwOnMissing: true });
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : `Missing secret for MCP header "${k}"`);
    }
    headers[k] = resolvedVal;
    if (resolvedVal !== rawVal && resolvedVal.length > 0) {
      secretsToRedact.push(resolvedVal);
    }
  }

  if (entry.apiKeySecret) {
    const secretName = extractSecretName(entry.apiKeySecret);
    const bearerToken = decryptedSecrets[secretName];
    if (!bearerToken) {
      throw new HttpError(
        502,
        `MCP server "${serverId}" references missing project secret "${secretName}"`,
      );
    }
    const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
    if (!hasAuthHeader) {
      headers.authorization = `Bearer ${bearerToken}`;
    }
    secretsToRedact.push(bearerToken);
  }

  return {
    id: entry.id,
    name: entry.name,
    url: entry.url,
    headers,
    secretsToRedact,
    stages: entry.stages,
    allowedTools: entry.allowedTools,
    timeoutMs: entry.timeoutMs,
    enabled: entry.enabled,
  };
}

export function stageKindToMcpStage(stageKind: StageKind, runKind: RunKind): McpStageKind | null {
  switch (stageKind) {
    case "PLANNING":
      return "PLANNING";
    case "DEVELOPMENT":
      return "DEVELOPMENT";
    case "AGENT_REVIEW":
      return "AGENT_REVIEW";
    case "VERIFY_COMPONENT":
      return runKind === "TEST_WRITER" ? "TEST_WRITER" : null;
    case "COMMAND_GATE":
    case "GITHUB_CHECKS":
    case "HUMAN_REVIEW":
    case "DEPLOY":
      return null;
  }
}

export function isStageAllowedForMcp(server: ResolvedMcpServer, spec: RunSpec): boolean {
  if (!server.enabled) return false;
  const mcpStage = stageKindToMcpStage(spec.stageKind, spec.runKind);
  if (!mcpStage) return false;
  return server.stages.includes(mcpStage);
}

/** Linear-time glob match (`*` = 0+ chars, `?` = 1 char), safe against ReDoS. */
export function matchSingleToolGlob(toolName: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let matchTi = 0;

  while (ti < toolName.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === toolName[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi;
      matchTi = ti;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      matchTi += 1;
      ti = matchTi;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

export function isMcpToolAllowed(toolName: string, allowedTools: readonly string[] | undefined): boolean {
  if (!allowedTools || allowedTools.length === 0) return true;
  return allowedTools.some((pattern) => matchSingleToolGlob(toolName, pattern));
}

export interface JsonRpcInspectResult {
  toolCalls: Array<{ id: string | number | null; toolName: string }>;
  hasToolsList: boolean;
  toolsListIds: Array<string | number>;
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function inspectMcpJsonRpcBody(body: Buffer): JsonRpcInspectResult {
  const empty: JsonRpcInspectResult = { toolCalls: [], hasToolsList: false, toolsListIds: [] };
  if (body.length === 0) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return empty;
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  const result: JsonRpcInspectResult = { toolCalls: [], hasToolsList: false, toolsListIds: [] };
  for (const item of items) {
    if (!isJsonObject(item) || typeof item.method !== "string") continue;
    const rawId = item.id;
    const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    if (item.method === "tools/call") {
      const toolName = isJsonObject(item.params) && typeof item.params.name === "string" ? item.params.name : "";
      result.toolCalls.push({ id, toolName });
    } else if (item.method === "tools/list") {
      result.hasToolsList = true;
      if (id !== null) result.toolsListIds.push(id);
    }
  }
  return result;
}

function filterToolsArrayInMessage(
  msg: unknown,
  allowedTools: readonly string[],
  toolsListIds: ReadonlySet<string | number>,
): unknown {
  if (!isJsonObject(msg)) return msg;
  const id = msg.id;
  if (toolsListIds.size > 0 && (typeof id === "string" || typeof id === "number") && !toolsListIds.has(id)) {
    return msg;
  }
  if (!isJsonObject(msg.result) || !Array.isArray(msg.result.tools)) return msg;
  const filteredTools = msg.result.tools.filter((tool) => {
    if (!isJsonObject(tool) || typeof tool.name !== "string") return false;
    return isMcpToolAllowed(tool.name, allowedTools);
  });
  return {
    ...msg,
    result: {
      ...msg.result,
      tools: filteredTools,
    },
  };
}

export function filterMcpToolsListPayload(
  rawText: string,
  contentType: string,
  allowedTools: readonly string[],
  toolsListIds: readonly (string | number)[],
): string {
  const idSet = new Set<string | number>(toolsListIds);
  const lowerCt = contentType.toLowerCase();

  if (lowerCt.includes("text/event-stream")) {
    const lines = rawText.split(/\r?\n/);
    const out = lines.map((line) => {
      if (!line.startsWith("data:")) return line;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr || payloadStr === "[DONE]") return line;
      try {
        const parsed = JSON.parse(payloadStr) as unknown;
        const next = Array.isArray(parsed)
          ? parsed.map((entry) => filterToolsArrayInMessage(entry, allowedTools, idSet))
          : filterToolsArrayInMessage(parsed, allowedTools, idSet);
        return `data: ${JSON.stringify(next)}`;
      } catch {
        return line;
      }
    });
    return out.join("\n");
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    const next = Array.isArray(parsed)
      ? parsed.map((entry) => filterToolsArrayInMessage(entry, allowedTools, idSet))
      : filterToolsArrayInMessage(parsed, allowedTools, idSet);
    return JSON.stringify(next);
  } catch {
    return rawText;
  }
}

export function joinMcpUpstreamUrl(baseUrl: string, segments: readonly string[], search: string): string {
  const parsedBase = assertSafeMcpUpstreamUrl(baseUrl);
  const encodedPath = segments.map((s) => encodeURIComponent(s)).join("/");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const pathPart = encodedPath.length > 0 ? `/${encodedPath}` : "";
  const joined = `${cleanBase}${pathPart}${search}`;
  const parsedJoined = assertSafeMcpUpstreamUrl(joined);
  if (parsedJoined.origin !== parsedBase.origin) {
    throw new HttpError(403, "MCP upstream URL origin mismatch");
  }
  return joined;
}

function parseJsonRpcMessagesFromResponse(text: string, contentType: string): JsonObject[] {
  const messages: JsonObject[] = [];
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const jsonPart = line.slice(5).trim();
      if (!jsonPart || jsonPart === "[DONE]") continue;
      try {
        const parsed = JSON.parse(jsonPart) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (isJsonObject(item)) messages.push(item);
          }
        } else if (isJsonObject(parsed)) {
          messages.push(parsed);
        }
      } catch {
        // Ignore malformed SSE event data line.
      }
    }
    return messages;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isJsonObject(item)) messages.push(item);
      }
    } else if (isJsonObject(parsed)) {
      messages.push(parsed);
    }
  } catch {
    // Non-JSON response body.
  }
  return messages;
}

function extractJsonRpcErrorMessage(msg: JsonObject): string | null {
  if (!isJsonObject(msg.error)) return null;
  if (typeof msg.error.message === "string" && msg.error.message.trim().length > 0) {
    return msg.error.message;
  }
  return JSON.stringify(msg.error);
}

/**
 * Probes an MCP server over Streamable HTTP (`initialize` -> `notifications/initialized` -> `tools/list`).
 */
export async function probeMcpServer(
  server: ResolvedMcpServer,
  fetchFn?: typeof fetch,
  timeoutMs = 10_000,
  lookupFn?: OutboundDnsLookupFn,
): Promise<McpServerTestResult> {
  // Every probe request validates the target and connects only to the validated
  // address (no second DNS resolution); `fetchFn` is a test seam.
  const pinnedFetch = (
    init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
  ): Promise<Response> =>
    safeFetch(server.url, init, {
      ...(lookupFn ? { lookupFn } : {}),
      ...(fetchFn ? { fetchImpl: fetchFn } : {}),
    });
  const startedAt = Date.now();
  const baseHeaders: Record<string, string> = {
    ...server.headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };

  try {
    const initController = new AbortController();
    const initTimer = setTimeout(() => initController.abort(), timeoutMs);
    let initRes: Response;
    try {
      initRes = await pinnedFetch({
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "sdlc-ai-probe", version: "1.0.0" },
          },
        }),
        signal: initController.signal,
      });
    } finally {
      clearTimeout(initTimer);
    }

    const initText = await initRes.text();
    if (!initRes.ok) {
      const safeBody = redactSecrets(initText.slice(0, 300), server.secretsToRedact);
      return {
        ok: false,
        serverName: null,
        protocolVersion: null,
        toolCount: 0,
        toolNames: [],
        latencyMs: Date.now() - startedAt,
        error: `MCP initialize failed (HTTP ${initRes.status})${safeBody ? `: ${safeBody}` : ""}`,
      };
    }

    const sessionId = initRes.headers.get("mcp-session-id");
    const initMessages = parseJsonRpcMessagesFromResponse(initText, initRes.headers.get("content-type") ?? "");
    const initMsg = initMessages.find((m) => m.id === 1) ?? initMessages[0];
    if (!initMsg) {
      return {
        ok: false,
        serverName: null,
        protocolVersion: null,
        toolCount: 0,
        toolNames: [],
        latencyMs: Date.now() - startedAt,
        error: "MCP server returned non-JSON response to initialize",
      };
    }
    const initErr = extractJsonRpcErrorMessage(initMsg);
    if (initErr) {
      return {
        ok: false,
        serverName: null,
        protocolVersion: null,
        toolCount: 0,
        toolNames: [],
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(`MCP initialize error: ${initErr}`, server.secretsToRedact),
      };
    }

    const initResult = isJsonObject(initMsg.result) ? initMsg.result : {};
    const serverInfo = isJsonObject(initResult.serverInfo) ? initResult.serverInfo : {};
    const serverName = typeof serverInfo.name === "string" ? serverInfo.name : server.name ?? null;
    const protocolVersion = typeof initResult.protocolVersion === "string" ? initResult.protocolVersion : null;

    const sessionHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    // Best-effort initialized notification; some lightweight servers return 202/204 or ignore notifications.
    const notifController = new AbortController();
    const notifTimer = setTimeout(() => notifController.abort(), Math.min(timeoutMs, 3_000));
    await pinnedFetch({
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: notifController.signal,
    })
      .then((r) => r.body?.cancel().catch(() => undefined))
      .catch(() => undefined)
      .finally(() => clearTimeout(notifTimer));

    const listController = new AbortController();
    const listTimer = setTimeout(() => listController.abort(), timeoutMs);
    let listRes: Response;
    try {
      listRes = await pinnedFetch({
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        signal: listController.signal,
      });
    } finally {
      clearTimeout(listTimer);
    }

    const listText = await listRes.text();
    if (!listRes.ok) {
      const safeBody = redactSecrets(listText.slice(0, 300), server.secretsToRedact);
      return {
        ok: false,
        serverName,
        protocolVersion,
        toolCount: 0,
        toolNames: [],
        latencyMs: Date.now() - startedAt,
        error: `MCP tools/list failed (HTTP ${listRes.status})${safeBody ? `: ${safeBody}` : ""}`,
      };
    }

    const listMessages = parseJsonRpcMessagesFromResponse(listText, listRes.headers.get("content-type") ?? "");
    const listMsg = listMessages.find((m) => m.id === 2) ?? listMessages[0];
    const listErr = listMsg ? extractJsonRpcErrorMessage(listMsg) : null;
    if (listErr) {
      return {
        ok: false,
        serverName,
        protocolVersion,
        toolCount: 0,
        toolNames: [],
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(`MCP tools/list error: ${listErr}`, server.secretsToRedact),
      };
    }

    const listResult = listMsg && isJsonObject(listMsg.result) ? listMsg.result : {};
    const rawTools = Array.isArray(listResult.tools) ? listResult.tools : [];
    const discoveredNames = rawTools
      .filter((t): t is JsonObject => isJsonObject(t) && typeof t.name === "string")
      .map((t) => t.name as string)
      .filter((name) => isMcpToolAllowed(name, server.allowedTools));

    return {
      ok: true,
      serverName,
      protocolVersion,
      toolCount: discoveredNames.length,
      toolNames: discoveredNames.slice(0, 100),
      latencyMs: Date.now() - startedAt,
      error: null,
    };
  } catch (err) {
    const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), server.secretsToRedact);
    return {
      ok: false,
      serverName: null,
      protocolVersion: null,
      toolCount: 0,
      toolNames: [],
      latencyMs: Date.now() - startedAt,
      error: `MCP probe failed: ${safeErr}`,
    };
  }
}

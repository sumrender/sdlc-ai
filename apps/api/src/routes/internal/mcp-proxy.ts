import { Hono, type Context } from "hono";
import { redactSecrets, type ProjectConfigV3, type RunSpec, type WorkerLogBatch } from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import { RunTokenError, type RunTokenSecret } from "../../execution/run-tokens.js";
import type { OutboundDnsLookupFn } from "../../security/outbound-url.js";
import type { RunLiveness } from "../../security/run-liveness.js";
import { safeFetch } from "../../security/safe-fetch.js";
import { readBodyWithLimit } from "../body.js";
import {
  filterMcpToolsListPayload,
  inspectMcpJsonRpcBody,
  isMcpToolAllowed,
  isStageAllowedForMcp,
  joinMcpUpstreamUrl,
  type ResolvedMcpServer,
} from "../mcp-proxy.js";
import {
  buildSafeResponseHeaders,
  DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES,
  extractBearerToken,
  jsonWithStatus,
  parseSafeSubPathSegments,
  rejectIfRunInactive,
  verifyRunOrSandbox,
  wrapSafeResponseStream,
  type InternalSandboxDeps,
  type VerifiedRunOrSandbox,
} from "./shared.js";

export interface InternalMcpProxyDeps {
  runTokenSecret: RunTokenSecret;
  sandbox?: Pick<InternalSandboxDeps, "resolveSandboxMcpContext">;
  getRunSpec(runId: string): Promise<RunSpec | null>;
  onLogs(runId: string, batch: WorkerLogBatch): Promise<void>;
  getRunLiveness?(runId: string): Promise<RunLiveness>;
  resolveMcpServer?(
    orgId: string,
    projectId: string,
    serverId: string,
    configOverride?: ProjectConfigV3,
  ): Promise<ResolvedMcpServer | null>;
  fetch?: typeof fetch;
  lookupFn?: OutboundDnsLookupFn;
  maxGitReceivePackBytes?: number;
}

export function createInternalMcpProxyRouter(deps: InternalMcpProxyDeps): Hono {
  const router = new Hono();
  const maxBodyBytes = deps.maxGitReceivePackBytes ?? DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES;

  // ---- ALL /internal/proxy/mcp/:serverId/* ----------------------------------
  const handleMcpProxy = async (c: Context): Promise<Response> => {
    const serverId = c.req.param("serverId") ?? "";
    if (!serverId || /[\s/\\.\0]/.test(serverId)) {
      return c.json({ error: "Invalid MCP server id" }, 400);
    }

    const method = c.req.method.toUpperCase();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return c.json({ error: `Unsupported HTTP method "${method}" for MCP proxy` }, 405);
    }

    const runJwt = extractBearerToken(c.req.header("authorization"));
    if (!runJwt) {
      return c.json({ error: "Missing MCP proxy run token" }, 401);
    }

    let authResult: VerifiedRunOrSandbox;
    try {
      authResult = verifyRunOrSandbox(runJwt, deps.runTokenSecret);
    } catch (err) {
      return c.json({ error: err instanceof RunTokenError ? err.message : "Invalid run token" }, 401);
    }

    if (!authResult.claims.scopes.includes("mcp")) {
      return c.json({ error: "Token lacks mcp scope" }, 403);
    }

    let mcpProjectId = authResult.claims.projectId;
    let mcpConfigOverride: ProjectConfigV3;
    let allowedSpecs: RunSpec[];
    let auditRunId: string | null = null;

    if (authResult.kind === "run") {
      const inactive = await rejectIfRunInactive(deps.getRunLiveness, authResult.claims.runId);
      if (inactive) return inactive;
      const runSpec = await deps.getRunSpec(authResult.claims.runId);
      if (!runSpec || runSpec.projectId !== authResult.claims.projectId) {
        return c.json({ error: "Run is not active" }, 403);
      }
      mcpProjectId = runSpec.projectId;
      mcpConfigOverride = runSpec.config;
      allowedSpecs = [runSpec];
      auditRunId = authResult.claims.runId;
    } else {
      const sbxCtx = await deps.sandbox?.resolveSandboxMcpContext(authResult.claims.sandboxId);
      if (!sbxCtx || sbxCtx.projectId !== authResult.claims.projectId || sbxCtx.activeRunSpecs.length === 0) {
        return c.json({ error: "No active runs on sandbox for MCP access" }, 403);
      }
      mcpProjectId = sbxCtx.projectId;
      mcpConfigOverride = sbxCtx.config;
      allowedSpecs = sbxCtx.activeRunSpecs;
      if (allowedSpecs.length === 1) {
        auditRunId = allowedSpecs[0]!.runId;
      }
    }

    const reqUrl = new URL(c.req.url);
    const prefixMatch = reqUrl.pathname.match(/^\/internal\/proxy\/mcp\/[^/]+(\/.*)?$/);
    const subPath = prefixMatch?.[1] ?? "";
    const segments = subPath === "" ? [] : parseSafeSubPathSegments(subPath);
    if (!segments) {
      return c.json({ error: "Forbidden MCP proxy path" }, 403);
    }

    if (!deps.resolveMcpServer) {
      return c.json({ error: "MCP proxy resolver is not configured" }, 404);
    }

    let resolved: ResolvedMcpServer | null;
    try {
      resolved = await deps.resolveMcpServer(authResult.claims.orgId, mcpProjectId, serverId, mcpConfigOverride);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      throw err;
    }

    if (!resolved) {
      return c.json({ error: `MCP server "${serverId}" is not configured` }, 404);
    }

    if (!allowedSpecs.some((spec) => isStageAllowedForMcp(resolved, spec))) {
      const stagesLabel = allowedSpecs.map((s) => s.stageKind).join(", ");
      return c.json({ error: `MCP server "${serverId}" is disabled for stage "${stagesLabel}"` }, 403);
    }

    let upstreamUrl: string;
    try {
      upstreamUrl = joinMcpUpstreamUrl(resolved.url, segments, reqUrl.search);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      throw err;
    }

    const upstreamHeaders = new Headers();
    const passthroughHeaders = [
      "content-type",
      "accept",
      "mcp-session-id",
      "mcp-protocol-version",
      "last-event-id",
      "user-agent",
    ];
    for (const name of passthroughHeaders) {
      const val = c.req.header(name);
      if (val) upstreamHeaders.set(name, val);
    }
    for (const [k, v] of Object.entries(resolved.headers)) {
      upstreamHeaders.set(k, v);
    }

    let bodyBytes: Buffer | undefined;
    let bodyArray: Uint8Array<ArrayBuffer> | undefined;
    let inspected = {
      toolCalls: [] as Array<{ id: string | number | null; toolName: string }>,
      hasToolsList: false,
      toolsListIds: [] as Array<string | number>,
    };

    if (method === "POST") {
      try {
        bodyBytes = await readBodyWithLimit(c.req.raw, maxBodyBytes);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonWithStatus({ error: err.message }, err.status);
        }
        throw err;
      }
      inspected = inspectMcpJsonRpcBody(bodyBytes);

      if (resolved.allowedTools && resolved.allowedTools.length > 0) {
        for (const call of inspected.toolCalls) {
          if (!isMcpToolAllowed(call.toolName, resolved.allowedTools)) {
            return c.json(
              {
                jsonrpc: "2.0",
                id: call.id,
                error: {
                  code: -32602,
                  message: `Tool "${call.toolName}" is not allowed by project MCP policy`,
                },
              },
              403,
            );
          }
        }
      }
      bodyArray = new Uint8Array(bodyBytes);
    }

    const allSecrets = [...resolved.secretsToRedact, runJwt];
    const emitToolAuditLogs = (status: number) => {
      if (!auditRunId || inspected.toolCalls.length === 0) return;
      const at = new Date().toISOString();
      const entries = inspected.toolCalls.map((call, idx) => ({
        seq: idx,
        stream: "system" as const,
        line: `[mcp] ${serverId} -> ${call.toolName || "(unknown)"} (${status})`,
        at,
      }));
      void deps.onLogs(auditRunId, { runId: auditRunId, entries }).catch(() => undefined);
    };

    try {
      // Validates the upstream and pins the connection to the validated address.
      const upstreamRes = await safeFetch(
        upstreamUrl,
        { method, headers: upstreamHeaders, body: bodyArray, signal: c.req.raw.signal },
        {
          ...(deps.lookupFn ? { lookupFn: deps.lookupFn } : {}),
          ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
        },
      );

      emitToolAuditLogs(upstreamRes.status);
      const respHeaders = buildSafeResponseHeaders(upstreamRes.headers);

      if (
        resolved.allowedTools &&
        resolved.allowedTools.length > 0 &&
        inspected.hasToolsList &&
        upstreamRes.ok &&
        upstreamRes.body
      ) {
        const rawText = await upstreamRes.text();
        const filteredText = filterMcpToolsListPayload(
          rawText,
          upstreamRes.headers.get("content-type") ?? "",
          resolved.allowedTools,
          inspected.toolsListIds,
        );
        return new Response(redactSecrets(filteredText, allSecrets), {
          status: upstreamRes.status,
          headers: respHeaders,
        });
      }

      return new Response(wrapSafeResponseStream(upstreamRes.body, allSecrets), {
        status: upstreamRes.status,
        headers: respHeaders,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: redactSecrets(err.message, allSecrets) }, err.status);
      }
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
      return c.json({ error: `MCP upstream error: ${safeErr}` }, 502);
    }
  };

  router.all("/internal/proxy/mcp/:serverId", handleMcpProxy);
  router.all("/internal/proxy/mcp/:serverId/*", handleMcpProxy);

  return router;
}

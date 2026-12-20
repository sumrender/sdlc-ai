import { Hono, type Context } from "hono";
import { redactSecrets, type ProjectConfigV3 } from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import { RunTokenError, type RunTokenSecret } from "../../execution/run-tokens.js";
import type { OutboundDnsLookupFn } from "../../security/outbound-url.js";
import type { RunLiveness } from "../../security/run-liveness.js";
import { safeFetch } from "../../security/safe-fetch.js";
import { readBodyWithLimit } from "../body.js";
import {
  tapLlmUsageStream,
  withStreamUsageRequested,
  type ProxyUsageDelta,
  type UsageGap,
} from "../llm-usage-tap.js";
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

// Only rewrite request bodies below this size when asking upstreams for stream usage.
const MAX_STREAM_USAGE_REWRITE_BYTES = 8 * 1024 * 1024;
// Upstreams known to accept OpenAI `stream_options.include_usage`.
const STREAM_USAGE_SAFE_HOSTS: ReadonlySet<string> = new Set(["api.openai.com", "opencode.ai"]);

/** Proxied LLM traffic that could not be attributed to a single run or fully metered. */
export interface UnattributedProxyUsage {
  orgId: string;
  projectId: string;
  taskId: string;
  /** Set when the request was authenticated with a sandbox token. */
  sandboxId: string | null;
  /** Set when the request was authenticated with a run token. */
  runId: string | null;
  /** Runs active on the sandbox when the response finished (empty or >1 means ambiguous). */
  candidateRunIds: string[];
  provider: string;
  reason: "sandbox_no_single_run" | UsageGap["reason"];
  /** Tokens observed for this response (all zero when the upstream reported none). */
  usage: ProxyUsageDelta;
  responseBytes: number;
  streamed: boolean;
}

export type LlmAuthScheme = "bearer" | "x-api-key" | "x-goog-api-key" | "none";

export interface ResolvedLlmProvider {
  baseUrl: string;
  apiKey?: string;
  authScheme: LlmAuthScheme;
}

export interface DefaultLlmEnvKeys {
  OPENCODE_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
}

export interface InternalLlmProxyDeps {
  runTokenSecret: RunTokenSecret;
  sandbox?: Pick<InternalSandboxDeps, "isSandboxActive" | "resolveSandboxMcpContext">;
  allowLocalOllama?: boolean;
  onProxyUsage?(runId: string, delta: ProxyUsageDelta): Promise<void>;
  /**
   * Receives LLM usage the proxy could not bill to one run (sandbox-token
   * traffic with zero/several active runs) and metering gaps (aborted streams,
   * responses without a usage block, oversized bodies) so they are recorded
   * explicitly rather than dropped.
   */
  onUnattributedProxyUsage?(event: UnattributedProxyUsage): void | Promise<void>;
  getRunLiveness?(runId: string): Promise<RunLiveness>;
  resolveLlmProvider(orgId: string, projectId: string, provider: string): Promise<ResolvedLlmProvider | null>;
  fetch?: typeof fetch;
  lookupFn?: OutboundDnsLookupFn;
  maxGitReceivePackBytes?: number;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

const BUILTIN_LLM_PROVIDERS: Record<
  string,
  {
    baseUrl: string;
    secretKey: keyof DefaultLlmEnvKeys;
    authScheme: "bearer" | "x-api-key" | "x-goog-api-key";
  }
> = {
  opencode: {
    baseUrl: "https://opencode.ai/zen/v1",
    secretKey: "OPENCODE_API_KEY",
    authScheme: "bearer",
  },
  "opencode-go": {
    baseUrl: "https://opencode.ai/zen/go/v1",
    secretKey: "OPENCODE_API_KEY",
    authScheme: "bearer",
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com/v1",
    secretKey: "ANTHROPIC_API_KEY",
    authScheme: "x-api-key",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    secretKey: "OPENAI_API_KEY",
    authScheme: "bearer",
  },
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    secretKey: "GEMINI_API_KEY",
    authScheme: "x-goog-api-key",
  },
};

/**
 * Resolves built-in and project-configured LLM providers using explicit provider
 * secret refs, standard tenant secrets, and env fallback keys (without ever exposing
 * raw keys to workers).
 */
export function resolveConfiguredLlmProvider(
  provider: string,
  config: ProjectConfigV3 | null,
  decryptedSecrets: Record<string, string>,
  envKeys: DefaultLlmEnvKeys,
): ResolvedLlmProvider | null {
  const entry = config?.agent.providers[provider];
  const customBaseUrl = nonEmpty(entry?.baseUrl);

  let explicitApiKey: string | undefined;
  if (entry?.apiKeySecret) {
    const rawRef = entry.apiKeySecret.trim();
    const tplMatch = rawRef.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
    const secretName = tplMatch?.[1] ?? rawRef;
    explicitApiKey = nonEmpty(decryptedSecrets[secretName]);
  }

  const builtin = BUILTIN_LLM_PROVIDERS[provider];
  if (builtin) {
    if (customBaseUrl) {
      return {
        baseUrl: customBaseUrl,
        apiKey: explicitApiKey,
        authScheme: explicitApiKey ? builtin.authScheme : "none",
      };
    }
    const key =
      explicitApiKey ?? nonEmpty(decryptedSecrets[builtin.secretKey]) ?? nonEmpty(envKeys[builtin.secretKey]);
    if (!key) return null;
    return {
      baseUrl: builtin.baseUrl,
      apiKey: key,
      authScheme: builtin.authScheme,
    };
  }

  if (provider === "ollama") {
    return {
      baseUrl: customBaseUrl ?? "http://host.docker.internal:11434/v1",
      apiKey: explicitApiKey,
      authScheme: explicitApiKey ? "bearer" : "none",
    };
  }

  if (!customBaseUrl) return null;
  return {
    baseUrl: customBaseUrl,
    apiKey: explicitApiKey,
    authScheme: explicitApiKey ? "bearer" : "none",
  };
}

function joinLlmUpstreamUrl(baseUrl: string, segments: readonly string[], search: string): string {
  const parsedBase = new URL(baseUrl);
  const cleanBase = baseUrl.replace(/\/+$/, "");
  let cleanSegments = [...segments];

  // Avoid doubling /v1 or /v1beta when baseUrl already includes the version suffix.
  if (cleanBase.endsWith("/v1") && cleanSegments[0] === "v1") {
    cleanSegments = cleanSegments.slice(1);
  } else if (cleanBase.endsWith("/v1beta") && cleanSegments[0] === "v1beta") {
    cleanSegments = cleanSegments.slice(1);
  }

  const encodedPath = cleanSegments.map((s) => encodeURIComponent(s).replace(/%3A/gi, ":")).join("/");
  const pathPart = encodedPath.length > 0 ? `/${encodedPath}` : "";
  const joined = `${cleanBase}${pathPart}${search}`;
  const parsedJoined = new URL(joined);
  if (parsedJoined.origin !== parsedBase.origin) {
    throw new HttpError(403, "LLM upstream URL origin mismatch");
  }
  return joined;
}

export function createInternalLlmProxyRouter(deps: InternalLlmProxyDeps): Hono {
  const router = new Hono();
  const maxBodyBytes = deps.maxGitReceivePackBytes ?? DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES;

  /**
   * Usage accounting for one proxied LLM response.
   * - Run token: billed to that run.
   * - Sandbox token: billed to the sandbox's single active run when there is
   *   exactly one; otherwise reported as unattributed against the sandbox/task.
   * Metering gaps (aborted stream, no usage block, oversized body) are always
   * reported through `onUnattributedProxyUsage` instead of being dropped.
   */
  const buildLlmUsageMeter = (
    authResult: VerifiedRunOrSandbox,
    provider: string,
  ): { onUsage: (delta: ProxyUsageDelta) => Promise<void>; onGap: (gap: UsageGap) => Promise<void> } | null => {
    if (!deps.onProxyUsage && !deps.onUnattributedProxyUsage) return null;
    const { claims } = authResult;
    const base = {
      orgId: claims.orgId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      sandboxId: authResult.kind === "sandbox" ? authResult.claims.sandboxId : null,
      runId: authResult.kind === "run" ? authResult.claims.runId : null,
      provider,
    };

    const sandboxRunIds = async (): Promise<string[]> => {
      if (authResult.kind !== "sandbox") return [];
      const ctx = await deps.sandbox?.resolveSandboxMcpContext(authResult.claims.sandboxId).catch(() => null);
      return ctx ? ctx.activeRunSpecs.map((spec) => spec.runId) : [];
    };

    return {
      onUsage: async (delta) => {
        if (authResult.kind === "run") {
          await deps.onProxyUsage?.(authResult.claims.runId, delta);
          return;
        }
        const candidateRunIds = await sandboxRunIds();
        const onlyRunId = candidateRunIds.length === 1 ? candidateRunIds[0] : undefined;
        if (onlyRunId && deps.onProxyUsage) {
          await deps.onProxyUsage(onlyRunId, delta);
          return;
        }
        await deps.onUnattributedProxyUsage?.({
          ...base,
          candidateRunIds,
          reason: "sandbox_no_single_run",
          usage: delta,
          responseBytes: 0,
          streamed: false,
        });
      },
      onGap: async (gap) => {
        if (!deps.onUnattributedProxyUsage) return;
        await deps.onUnattributedProxyUsage({
          ...base,
          candidateRunIds: await sandboxRunIds(),
          reason: gap.reason,
          usage: gap.partial,
          responseBytes: gap.responseBytes,
          streamed: gap.streamed,
        });
      },
    };
  };

  // ---- ALL /internal/proxy/llm/:provider/* ----------------------------------
  const handleLlmProxy = async (c: Context): Promise<Response> => {
    const provider = c.req.param("provider") ?? "";
    if (!provider || /[\s/\\.\0]/.test(provider)) {
      return c.json({ error: "Invalid LLM provider name" }, 400);
    }

    const reqUrl = new URL(c.req.url);

    const queryKey = reqUrl.searchParams.get("key")?.trim() || null;
    const runJwt =
      extractBearerToken(c.req.header("authorization")) ??
      c.req.header("x-api-key")?.trim() ??
      c.req.header("x-goog-api-key")?.trim() ??
      queryKey;

    if (!runJwt) {
      return c.json({ error: "Missing LLM proxy run token" }, 401);
    }

    let authResult: VerifiedRunOrSandbox;
    try {
      authResult = verifyRunOrSandbox(runJwt, deps.runTokenSecret);
    } catch (err) {
      return c.json({ error: err instanceof RunTokenError ? err.message : "Invalid run token" }, 401);
    }

    if (!authResult.claims.scopes.includes("llm")) {
      return c.json({ error: "Token lacks llm scope" }, 403);
    }
    if (authResult.kind === "sandbox") {
      const active = (await deps.sandbox?.isSandboxActive(authResult.claims.sandboxId)) ?? false;
      if (!active) {
        return c.json({ error: "Sandbox is not active" }, 403);
      }
    } else {
      const inactive = await rejectIfRunInactive(deps.getRunLiveness, authResult.claims.runId);
      if (inactive) return inactive;
    }

    const prefixMatch = reqUrl.pathname.match(/^\/internal\/proxy\/llm\/[^/]+(\/.*)?$/);
    const subPath = prefixMatch?.[1] ?? "";
    const segments = subPath === "" ? [] : parseSafeSubPathSegments(subPath);
    if (!segments) {
      return c.json({ error: "Forbidden LLM proxy path" }, 403);
    }

    const resolved = await deps.resolveLlmProvider(authResult.claims.orgId, authResult.claims.projectId, provider);
    if (!resolved) {
      console.warn(
        `[llm-proxy] provider "${provider}" is not configured for org=${authResult.claims.orgId} project=${authResult.claims.projectId}`,
      );
      return c.json({ error: `LLM provider "${provider}" is not configured` }, 404);
    }

    const forwardParams = new URLSearchParams(reqUrl.searchParams);
    if (queryKey && queryKey === runJwt) {
      forwardParams.delete("key");
    }
    const searchStr = forwardParams.toString();
    let upstreamUrl: string;
    try {
      upstreamUrl = joinLlmUpstreamUrl(resolved.baseUrl, segments, searchStr ? `?${searchStr}` : "");
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      throw err;
    }

    const upstreamHeaders = new Headers();
    const strippedReqHeaders = new Set([
      "authorization",
      "x-api-key",
      "x-goog-api-key",
      "host",
      "cookie",
      "content-length",
      "connection",
      "keep-alive",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
    ]);
    c.req.raw.headers.forEach((value, key) => {
      if (!strippedReqHeaders.has(key.toLowerCase())) {
        upstreamHeaders.set(key, value);
      }
    });

    if (resolved.authScheme === "bearer" && resolved.apiKey) {
      upstreamHeaders.set("authorization", `Bearer ${resolved.apiKey}`);
      // OpenCode Zen / Go are multi-protocol gateways: OpenAI routes use Bearer,
      // Anthropic /messages routes require x-api-key, and Google /models routes accept x-goog-api-key.
      if (provider === "opencode" || provider === "opencode-go") {
        upstreamHeaders.set("x-api-key", resolved.apiKey);
        if (segments[0] === "models") {
          upstreamHeaders.set("x-goog-api-key", resolved.apiKey);
        }
      }
    } else if (resolved.authScheme === "x-api-key" && resolved.apiKey) {
      upstreamHeaders.set("x-api-key", resolved.apiKey);
    } else if (resolved.authScheme === "x-goog-api-key" && resolved.apiKey) {
      upstreamHeaders.set("x-goog-api-key", resolved.apiKey);
    }

    const method = c.req.method.toUpperCase();
    let body: Uint8Array<ArrayBuffer> | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        const buf = await readBodyWithLimit(c.req.raw, maxBodyBytes);
        body = new Uint8Array(buf);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonWithStatus({ error: err.message }, err.status);
        }
        throw err;
      }

      // OpenAI-style streams only report token usage when asked to. Add the
      // option for upstreams known to support it so streamed calls are metered.
      const isChatCompletions =
        method === "POST" &&
        segments.length >= 2 &&
        segments[segments.length - 2] === "chat" &&
        segments[segments.length - 1] === "completions";
      if (
        isChatCompletions &&
        body.byteLength <= MAX_STREAM_USAGE_REWRITE_BYTES &&
        (c.req.header("content-type") ?? "").toLowerCase().includes("application/json") &&
        !c.req.header("content-encoding") &&
        STREAM_USAGE_SAFE_HOSTS.has(new URL(upstreamUrl).hostname.toLowerCase())
      ) {
        const rewritten = withStreamUsageRequested(Buffer.from(body).toString("utf8"));
        if (rewritten !== null) {
          body = new Uint8Array(Buffer.from(rewritten, "utf8"));
        }
      }
    }

    const llmSecrets = resolved.apiKey ? [resolved.apiKey, runJwt] : [runJwt];
    try {
      // safeFetch validates the upstream and connects only to the validated
      // address (no second DNS resolution => no rebinding window); no redirects.
      const upstreamRes = await safeFetch(
        upstreamUrl,
        { method, headers: upstreamHeaders, body, signal: c.req.raw.signal },
        {
          allowLocalhost: provider === "ollama" && Boolean(deps.allowLocalOllama),
          ...(deps.lookupFn ? { lookupFn: deps.lookupFn } : {}),
          ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
        },
      );
      if (!upstreamRes.ok) {
        console.warn(
          `[llm-proxy] upstream error status=${upstreamRes.status} provider=${provider} path=${subPath || "/"} org=${authResult.claims.orgId} project=${authResult.claims.projectId}`,
        );
      }
      const respHeaders = buildSafeResponseHeaders(upstreamRes.headers);
      const safeStream = wrapSafeResponseStream(upstreamRes.body, llmSecrets);
      const meter = buildLlmUsageMeter(authResult, provider);
      const tappedStream =
        meter && upstreamRes.ok && method !== "GET" && method !== "HEAD"
          ? tapLlmUsageStream(safeStream, upstreamRes.headers.get("content-type"), meter.onUsage, {
              onGap: meter.onGap,
            })
          : safeStream;
      return new Response(tappedStream, {
        status: upstreamRes.status,
        headers: respHeaders,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), llmSecrets);
      return c.json({ error: `LLM upstream error: ${safeErr}` }, 502);
    }
  };

  router.all("/internal/proxy/llm/:provider", handleLlmProxy);
  router.all("/internal/proxy/llm/:provider/*", handleLlmProxy);

  return router;
}

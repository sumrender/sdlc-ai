import zlib from "node:zlib";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ArtifactTypeSchema,
  redactSecrets,
  SandboxHeartbeatPayloadSchema,
  SandboxReadyPayloadSchema,
  WorkerChatBatchSchema,
  WorkerCompletePayloadSchema,
  WorkerLogBatchSchema,
  WorkerStateReportSchema,
  type ArtifactType,
  type ProjectConfigV3,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
  type SandboxHeartbeatPayload,
  type SandboxReadyPayload,
  type WorkerChatBatch,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
  type WorkerStateReport,
} from "@sdlc-ai/shared";
import { HttpError } from "../errors.js";
import {
  RunTokenError,
  verifyRunToken,
  verifySandboxToken,
  type RunTokenClaims,
  type RunTokenSecret,
  type SandboxTokenClaims,
} from "../execution/run-tokens.js";
import { TenantArtifactStore } from "../artifacts/store.js";
import type { ArtifactStore } from "../ports.js";
import type { OutboundDnsLookupFn } from "../security/outbound-url.js";
import { isRunUsable, type RunLiveness } from "../security/run-liveness.js";
import { safeFetch } from "../security/safe-fetch.js";
import { readBodyWithLimit } from "./body.js";
import {
  tapLlmUsageStream,
  withStreamUsageRequested,
  type ProxyUsageDelta,
  type UsageGap,
} from "./llm-usage-tap.js";
import {
  filterMcpToolsListPayload,
  inspectMcpJsonRpcBody,
  isMcpToolAllowed,
  isStageAllowedForMcp,
  joinMcpUpstreamUrl,
  type ResolvedMcpServer,
} from "./mcp-proxy.js";

const DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_MAX_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50 MiB
const DEFAULT_MAX_WORKER_BATCH_BYTES = 4 * 1024 * 1024; // log / chat batches
const DEFAULT_MAX_CONTROL_JSON_BYTES = 1024 * 1024; // complete / state / ready / heartbeat payloads
const DEFAULT_RUN_COMPLETION_GRACE_MS = 60_000;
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

export interface ProjectGitTarget {
  owner: string;
  repo: string;
  githubToken: string;
}

export type LlmAuthScheme = "bearer" | "x-api-key" | "x-goog-api-key" | "none";

export interface ResolvedLlmProvider {
  baseUrl: string;
  apiKey?: string;
  authScheme: LlmAuthScheme;
}

export interface RecordArtifactInput {
  runId: string;
  taskId: string;
  projectId: string;
  stageId: string;
  runScope?: "task" | "e2e";
  type: ArtifactType;
  name: string;
  storageKey: string;
  contentType: string;
  sizeBytes: number;
}

export interface InternalSandboxDeps {
  getBootstrapSpec(sandboxId: string): Promise<SandboxBootstrapSpec | null>;
  isSandboxActive(sandboxId: string): Promise<boolean>;
  resolveSandboxMcpContext(
    sandboxId: string,
  ): Promise<{ projectId: string; config: ProjectConfigV3; activeRunSpecs: RunSpec[] } | null>;
  onSandboxReady(sandboxId: string, payload: SandboxReadyPayload): Promise<boolean>;
  onSandboxHeartbeat(sandboxId: string, payload: SandboxHeartbeatPayload): Promise<boolean>;
  attachStream(
    sandboxId: string,
    sink: { send: (cmd: SandboxCommand) => Promise<void>; close: () => void },
  ): () => void;
  refreshSandboxToken(sandboxId: string): Promise<{ token: string; expiresAt: string } | null>;
  refreshRunToken(sandboxId: string, runId: string): Promise<{ token: string; expiresAt: string } | null>;
}

export interface InternalRouterDeps {
  runTokenSecret: RunTokenSecret;
  artifacts: ArtifactStore;
  sandbox?: InternalSandboxDeps;
  streamKeepaliveMs?: number;
  allowLocalOllama?: boolean;
  getRunSpec(runId: string): Promise<RunSpec | null>;
  getSecretsForRun?(orgId: string, projectId: string, runId: string): Promise<readonly string[]>;
  onLogs(runId: string, batch: WorkerLogBatch): Promise<void>;
  onChat?(runId: string, batch: WorkerChatBatch): Promise<void>;
  recordArtifact(input: RecordArtifactInput & { orgId: string }): Promise<void>;
  onComplete(runId: string, payload: WorkerCompletePayload): Promise<void>;
  getRunControl?(runId: string): Promise<WorkerControlResponse | null>;
  onRunState?(runId: string, report: WorkerStateReport): Promise<void>;
  onProxyUsage?(runId: string, delta: ProxyUsageDelta): Promise<void>;
  /**
   * Receives LLM usage the proxy could not bill to one run (sandbox-token
   * traffic with zero/several active runs) and metering gaps (aborted streams,
   * responses without a usage block, oversized bodies) so they are recorded
   * explicitly rather than dropped.
   */
  onUnattributedProxyUsage?(event: UnattributedProxyUsage): void | Promise<void>;
  /**
   * Run-liveness probe. When provided, run tokens of runs that are no longer
   * active are rejected for /spec, the git/LLM/MCP proxies and (after a short
   * grace) artifact uploads, instead of staying valid until `exp`.
   */
  getRunLiveness?(runId: string): Promise<RunLiveness>;
  /** Grace window after a run ends during which final artifact uploads are still accepted. */
  runCompletionGraceMs?: number;
  maxArtifactBytes?: number;
  maxWorkerBatchBytes?: number;
  onPreviewReady?(runId: string, payload: { targetPort: number; bridgePort: number }): Promise<void>;
  getProjectGitTarget(orgId: string, projectId: string): Promise<ProjectGitTarget | null>;
  resolveLlmProvider(orgId: string, projectId: string, provider: string): Promise<ResolvedLlmProvider | null>;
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

export interface GitRefUpdate {
  oldSha: string;
  newSha: string;
  refName: string;
}

/**
 * Parses Smart HTTP git-receive-pack pkt-line ref-update commands up to the
 * `0000` flush-pkt boundary (prior to the binary PACK payload).
 */
export function parseGitReceivePackRefs(buf: Buffer): GitRefUpdate[] {
  const updates: GitRefUpdate[] = [];
  let offset = 0;
  let sawFlush = false;

  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString("ascii");
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      throw new HttpError(400, "Invalid git pkt-line length header");
    }
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0) {
      sawFlush = true;
      break;
    }
    if (pktLen < 4 || offset + pktLen > buf.length) {
      throw new HttpError(400, "Truncated or invalid git pkt-line length");
    }

    const payload = buf.subarray(offset + 4, offset + pktLen).toString("utf8");
    offset += pktLen;

    const nulIdx = payload.indexOf("\0");
    const cmdPart = (nulIdx >= 0 ? payload.slice(0, nulIdx) : payload).replace(/\r?\n$/, "");
    const parts = cmdPart.split(" ");
    if (parts.length !== 3) {
      throw new HttpError(400, "Malformed git ref-update command");
    }
    const [oldSha, newSha, refName] = parts;
    if (
      !oldSha ||
      !newSha ||
      !refName ||
      !/^[0-9a-fA-F]{40,64}$/.test(oldSha) ||
      !/^[0-9a-fA-F]{40,64}$/.test(newSha) ||
      /[\x00-\x1f\x7f\s]/.test(refName)
    ) {
      throw new HttpError(400, "Invalid git ref-update SHA or refname");
    }
    updates.push({ oldSha, newSha, refName });
  }

  if (buf.length > 0 && !sawFlush) {
    throw new HttpError(400, "Missing git pkt-line flush terminator");
  }

  return updates;
}

const JsonArtifactUploadSchema = z
  .object({
    type: ArtifactTypeSchema,
    name: z.string().min(1),
    contentType: z.string().min(1).default("application/octet-stream"),
    content: z.string().optional(),
    dataBase64: z.string().optional(),
  })
  .refine((v) => v.content !== undefined || v.dataBase64 !== undefined, {
    message: "Either content or dataBase64 is required",
  });

function sanitizeArtifactName(rawName: string): string {
  if (!rawName || rawName.includes("\0") || rawName.includes("\\") || rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new HttpError(400, `Invalid artifact name "${rawName}"`);
  }
  const segments = rawName.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..") || segments[0] === ".meta") {
    throw new HttpError(400, `Unsafe artifact name "${rawName}"`);
  }
  return segments.join("/");
}

function decodeHeaderComponent(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function extractBasicPassword(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Basic\s+(.+)$/i);
  if (!match?.[1]) return null;
  try {
    const decoded = Buffer.from(match[1].trim(), "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx === -1) return null;
    const password = decoded.slice(colonIdx + 1);
    return password.length > 0 ? password : null;
  } catch {
    return null;
  }
}

const ENCODED_DELIMITER_RE = /%(?:2f|5c|3f|23|00)/i;
const PCT_ENCODED_RE = /%[0-9a-fA-F]{2}/;

/**
 * Normalizes and validates a proxy subpath, rejecting encoded separators,
 * double-encoding, double slashes, `.`/`..` segments, and control characters.
 */
function parseSafeSubPathSegments(rawSubPath: string): string[] | null {
  if (!rawSubPath.startsWith("/")) return null;
  if (rawSubPath.includes("\0") || rawSubPath.includes("\\") || rawSubPath.includes("//")) {
    return null;
  }
  if (ENCODED_DELIMITER_RE.test(rawSubPath)) {
    return null;
  }

  const rawSegments = rawSubPath.slice(1).split("/");
  if (rawSegments.length === 1 && rawSegments[0] === "") {
    return [];
  }

  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (rawSeg.length === 0) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    // Reject double-encoding (e.g. %252e), path separators, NUL, control chars, `.` and `..`.
    if (
      PCT_ENCODED_RE.test(decoded) ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0") ||
      /[\x00-\x1f\x7f]/.test(decoded) ||
      decoded === "" ||
      decoded === "." ||
      decoded === ".."
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments;
}

function wrapSafeResponseStream(
  body: ReadableStream<Uint8Array> | null,
  secrets: readonly string[],
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (value) {
          controller.enqueue(value);
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        controller.error(new Error(`Upstream stream error: ${msg}`));
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

function buildSafeResponseHeaders(upstreamHeaders: Headers, extra?: Record<string, string>): Headers {
  const out = new Headers();
  const skip = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
  ]);
  upstreamHeaders.forEach((value, key) => {
    if (!skip.has(key.toLowerCase())) {
      out.set(key, value);
    }
  });
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      out.set(k, v);
    }
  }
  return out;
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

export interface DefaultLlmEnvKeys {
  OPENCODE_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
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

export function createInternalRouter(deps: InternalRouterDeps): Hono {
  const router = new Hono();
  const fetchFn = deps.fetch ?? fetch;
  const maxReceivePackBytes = deps.maxGitReceivePackBytes ?? DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES;
  const maxArtifactBytes = deps.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxWorkerBatchBytes = deps.maxWorkerBatchBytes ?? DEFAULT_MAX_WORKER_BATCH_BYTES;
  const runCompletionGraceMs = deps.runCompletionGraceMs ?? DEFAULT_RUN_COMPLETION_GRACE_MS;

  const jsonWithStatus = (body: Record<string, unknown>, status: number): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });

  router.onError((err, c) => {
    const authHdr = c.req.header("authorization");
    const candidateTokens = [
      extractBearerToken(authHdr),
      extractBasicPassword(authHdr),
      c.req.header("x-api-key")?.trim() ?? null,
      c.req.header("x-goog-api-key")?.trim() ?? null,
    ].filter((t): t is string => Boolean(t && t.length > 0));
    if (err instanceof HttpError) {
      return jsonWithStatus({ error: redactSecrets(err.message, candidateTokens) }, err.status);
    }
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), candidateTokens);
    console.error(`[internal] ${c.req.method} ${c.req.path} failed: ${msg}`);
    return c.json({ error: "Internal control-plane error" }, 500);
  });

  const verifyBearer = (c: Context): { token: string; claims: RunTokenClaims } | Response => {
    const token = extractBearerToken(c.req.header("authorization"));
    if (!token) {
      return c.json({ error: "Missing Bearer run token" }, 401);
    }
    try {
      const claims = verifyRunToken(token, deps.runTokenSecret);
      return { token, claims };
    } catch (err) {
      const msg = err instanceof RunTokenError ? err.message : "Invalid run token";
      return c.json({ error: msg }, 401);
    }
  };

  const verifySandboxBearer = (c: Context): { token: string; claims: SandboxTokenClaims } | Response => {
    const token = extractBearerToken(c.req.header("authorization"));
    if (!token) {
      return c.json({ error: "Missing Bearer sandbox token" }, 401);
    }
    try {
      const claims = verifySandboxToken(token, deps.runTokenSecret);
      return { token, claims };
    } catch (err) {
      const msg = err instanceof RunTokenError ? err.message : "Invalid sandbox token";
      return c.json({ error: msg }, 401);
    }
  };

  /** Reads a JSON body under `maxBytes`; returns a ready 400/413 response on failure. */
  const readLimitedJson = async (
    c: Context,
    maxBytes: number,
    invalidMessage = "Request body must be valid JSON",
  ): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> => {
    let raw: Buffer;
    try {
      raw = await readBodyWithLimit(c.req.raw, maxBytes);
    } catch (err) {
      if (err instanceof HttpError) {
        return { ok: false, response: jsonWithStatus({ error: err.message }, err.status) };
      }
      throw err;
    }
    try {
      return { ok: true, value: JSON.parse(raw.toString("utf8")) as unknown };
    } catch {
      return { ok: false, response: jsonWithStatus({ error: invalidMessage }, 400) };
    }
  };

  /**
   * Binds a run token to the liveness of its run: a token for a completed,
   * failed, timed-out or cancelled run is refused even though its `exp` has
   * not passed. `graceMs` keeps final uploads working right after the run ends.
   */
  const rejectIfRunInactive = async (runId: string, graceMs = 0): Promise<Response | null> => {
    if (!deps.getRunLiveness) return null;
    const liveness = await deps.getRunLiveness(runId);
    if (isRunUsable(liveness, graceMs, Date.now())) return null;
    return jsonWithStatus({ error: "Run is not active", code: "RUN_NOT_ACTIVE" }, 403);
  };

  const verifyRunOrSandbox = (
    jwt: string,
  ): { kind: "run"; claims: RunTokenClaims } | { kind: "sandbox"; claims: SandboxTokenClaims } => {
    try {
      return { kind: "run", claims: verifyRunToken(jwt, deps.runTokenSecret) };
    } catch {
      return { kind: "sandbox", claims: verifySandboxToken(jwt, deps.runTokenSecret) };
    }
  };

  // ---- GET /internal/runs/:runId/spec ---------------------------------------
  router.get("/internal/runs/:runId/spec", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("spec")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    // The spec carries resolvedSecrets: never hand it out for a finished run.
    const inactive = await rejectIfRunInactive(runId);
    if (inactive) return inactive;

    const spec = await deps.getRunSpec(runId);
    if (!spec) {
      return c.json({ error: "RunSpec not found" }, 404);
    }
    return c.json(spec, 200);
  });

  // ---- POST /internal/runs/:runId/logs --------------------------------------
  router.post("/internal/runs/:runId/logs", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("logs")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, maxWorkerBatchBytes);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerLogBatchSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Log batch runId mismatch" }, 400);
    }

    const runSecrets = (await deps.getSecretsForRun?.(auth.claims.orgId, auth.claims.projectId, runId)) ?? [];
    const redactList = [auth.token, ...runSecrets];
    const redactedBatch: WorkerLogBatch = {
      runId: parsed.data.runId,
      entries: parsed.data.entries.map((entry) => ({
        ...entry,
        ...(entry.source ? { source: redactSecrets(entry.source, redactList) } : {}),
        line: redactSecrets(entry.line, redactList),
      })),
    };

    await deps.onLogs(runId, redactedBatch);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/chat --------------------------------------
  router.post("/internal/runs/:runId/chat", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("logs")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, maxWorkerBatchBytes);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerChatBatchSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Chat batch runId mismatch" }, 400);
    }

    const runSecrets = (await deps.getSecretsForRun?.(auth.claims.orgId, auth.claims.projectId, runId)) ?? [];
    const redactList = [auth.token, ...runSecrets];
    const redactUnknown = (val: unknown): unknown => {
      if (typeof val === "string") return redactSecrets(val, redactList);
      if (Array.isArray(val)) return val.map(redactUnknown);
      if (val !== null && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = redactUnknown(v);
        }
        return out;
      }
      return val;
    };

    const redactedBatch: WorkerChatBatch = {
      runId: parsed.data.runId,
      events: parsed.data.events.map((ev) => ({
        ...ev,
        text: redactSecrets(ev.text, redactList),
        ...(ev.toolOutput !== undefined
          ? { toolOutput: ev.toolOutput === null ? null : redactSecrets(ev.toolOutput, redactList) }
          : {}),
        ...(ev.toolInput !== undefined
          ? {
              toolInput:
                ev.toolInput === null
                  ? null
                  : (redactUnknown(ev.toolInput) as Record<string, unknown>),
            }
          : {}),
      })),
    };

    await deps.onChat?.(runId, redactedBatch);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/artifacts ---------------------------------
  router.post("/internal/runs/:runId/artifacts", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("artifacts")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    // Allow a short grace after the run ends so a final upload racing
    // completion/cancellation is not lost; afterwards the token is dead.
    const inactive = await rejectIfRunInactive(runId, runCompletionGraceMs);
    if (inactive) return inactive;

    const reqContentType = (c.req.header("content-type") ?? "").toLowerCase();
    let artifactType: ArtifactType;
    let artifactName: string;
    let artifactContentType = "application/octet-stream";
    let bodyBuffer: Buffer;

    try {
      if (reqContentType.includes("multipart/form-data")) {
        // Buffer under the cap first: formData() itself would read an unbounded body.
        const rawForm = await readBodyWithLimit(c.req.raw, maxArtifactBytes);
        const form = await new Response(new Uint8Array(rawForm), {
          headers: { "content-type": c.req.header("content-type") ?? "" },
        }).formData();
        const fileField = form.get("file");
        if (!fileField || typeof fileField === "string") {
          return c.json({ error: 'Multipart upload requires a "file" field' }, 400);
        }

        const formType = form.get("type");
        const rawType = (typeof formType === "string" ? formType : undefined) ?? c.req.header("x-artifact-type");
        const parsedType = ArtifactTypeSchema.safeParse(rawType);
        if (!parsedType.success) {
          return c.json({ error: "Invalid or missing artifact type" }, 400);
        }

        const maybeNamed = "name" in fileField && typeof fileField.name === "string" ? fileField.name : undefined;
        const formName = form.get("name");
        const rawName =
          (typeof formName === "string" ? formName : undefined) ??
          decodeHeaderComponent(c.req.header("x-artifact-name")) ??
          maybeNamed;
        if (!rawName) {
          return c.json({ error: "Missing artifact name" }, 400);
        }

        const formCt = form.get("contentType");
        artifactContentType =
          (typeof formCt === "string" && formCt.trim().length > 0 ? formCt.trim() : undefined) ??
          (fileField.type && fileField.type.trim().length > 0 ? fileField.type : undefined) ??
          "application/octet-stream";
        artifactType = parsedType.data;
        artifactName = sanitizeArtifactName(rawName);
        bodyBuffer = Buffer.from(await fileField.arrayBuffer());
      } else if (reqContentType.includes("application/json")) {
        const jsonBody = await readLimitedJson(c, maxArtifactBytes, "Invalid JSON artifact payload");
        if (!jsonBody.ok) return jsonBody.response;
        const parsed = JsonArtifactUploadSchema.safeParse(jsonBody.value);
        if (!parsed.success) {
          return c.json({ error: parsed.error.message }, 400);
        }
        artifactType = parsed.data.type;
        artifactName = sanitizeArtifactName(parsed.data.name);
        artifactContentType = parsed.data.contentType;
        bodyBuffer =
          parsed.data.dataBase64 !== undefined
            ? Buffer.from(parsed.data.dataBase64, "base64")
            : Buffer.from(parsed.data.content ?? "", "utf8");
      } else {
        const rawType = c.req.header("x-artifact-type") ?? c.req.query("type");
        const parsedType = ArtifactTypeSchema.safeParse(rawType);
        if (!parsedType.success) {
          return c.json({ error: "Invalid or missing X-Artifact-Type header" }, 400);
        }
        const rawName = decodeHeaderComponent(c.req.header("x-artifact-name")) ?? c.req.query("name");
        if (!rawName) {
          return c.json({ error: "Missing X-Artifact-Name header" }, 400);
        }
        artifactType = parsedType.data;
        artifactName = sanitizeArtifactName(rawName);
        artifactContentType = c.req.header("content-type")?.trim() || "application/octet-stream";
        bodyBuffer = await readBodyWithLimit(c.req.raw, maxArtifactBytes);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      throw err;
    }

    const storageKey =
      auth.claims.runScope === "e2e"
        ? `e2e-runs/${runId}/${artifactName}`
        : `tasks/${auth.claims.taskId}/runs/${runId}/${artifactName}`;
    const stored = await TenantArtifactStore.forOrg(deps.artifacts, auth.claims.orgId).put(
      storageKey,
      bodyBuffer,
      artifactContentType,
    );

    await deps.recordArtifact({
      orgId: auth.claims.orgId,
      runId,
      taskId: auth.claims.taskId,
      projectId: auth.claims.projectId,
      stageId: auth.claims.stageId,
      runScope: auth.claims.runScope,
      type: artifactType,
      name: artifactName,
      storageKey: stored.storageKey,
      contentType: stored.contentType,
      sizeBytes: stored.sizeBytes,
    });

    return c.json(
      {
        type: artifactType,
        name: artifactName,
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      },
      201,
    );
  });

  // ---- POST /internal/runs/:runId/complete ----------------------------------
  router.post("/internal/runs/:runId/complete", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("complete")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerCompletePayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Completion payload runId mismatch" }, 400);
    }

    await deps.onComplete(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/preview-ready -----------------------------
  const PreviewReadyBodySchema = z.object({
    targetPort: z.number().int().min(1).max(65535),
    bridgePort: z.number().int().min(1).max(65535),
  });

  router.post("/internal/runs/:runId/preview-ready", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("preview")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = PreviewReadyBodySchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }

    await deps.onPreviewReady?.(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  // ---- GET /internal/runs/:runId/control ------------------------------------
  router.get("/internal/runs/:runId/control", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("control")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    if (!deps.getRunControl) {
      return c.json({ controlState: "RUNNING", commands: [] }, 200);
    }
    const control = await deps.getRunControl(runId);
    if (!control) {
      return c.json({ error: "Agent run not found" }, 404);
    }
    return c.json(control, 200);
  });

  // ---- POST /internal/runs/:runId/state -------------------------------------
  router.post("/internal/runs/:runId/state", async (c) => {
    const auth = verifyBearer(c);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("control")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerStateReportSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "State report runId mismatch" }, 400);
    }

    await deps.onRunState?.(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  // ---- ALL /internal/proxy/git/:projectId/* ---------------------------------
  router.all("/internal/proxy/git/:projectId/*", async (c) => {
    const projectId = c.req.param("projectId");
    const authHeader = c.req.header("authorization");
    const runJwt = extractBasicPassword(authHeader) ?? extractBearerToken(authHeader);

    if (!runJwt) {
      c.header("WWW-Authenticate", 'Basic realm="sdlc-git"');
      return c.json({ error: "Authentication required" }, 401);
    }

    let authResult: { kind: "run"; claims: RunTokenClaims } | { kind: "sandbox"; claims: SandboxTokenClaims };
    try {
      authResult = verifyRunOrSandbox(runJwt);
    } catch (err) {
      c.header("WWW-Authenticate", 'Basic realm="sdlc-git"');
      return c.json({ error: err instanceof RunTokenError ? err.message : "Invalid run token" }, 401);
    }

    if (authResult.claims.projectId !== projectId) {
      return c.json({ error: "Token projectId mismatch" }, 403);
    }
    if (authResult.kind === "sandbox") {
      const active = (await deps.sandbox?.isSandboxActive(authResult.claims.sandboxId)) ?? false;
      if (!active) {
        return c.json({ error: "Sandbox is not active" }, 403);
      }
    } else {
      const inactive = await rejectIfRunInactive(authResult.claims.runId);
      if (inactive) return inactive;
    }

    const target = await deps.getProjectGitTarget(authResult.claims.orgId, projectId);
    if (!target) {
      return c.json({ error: "Project git target not found" }, 404);
    }

    const reqUrl = new URL(c.req.url);
    const prefixMatch = reqUrl.pathname.match(/^\/internal\/proxy\/git\/[^/]+(\/.*)$/);
    const subPath = prefixMatch?.[1] ?? "";
    const segments = parseSafeSubPathSegments(subPath);
    if (!segments || segments.length < 3) {
      return c.json({ error: "Forbidden git path" }, 403);
    }

    const [reqOwner = "", reqRepoGit = "", ...restSegments] = segments;
    if (
      reqOwner.toLowerCase() !== target.owner.toLowerCase() ||
      reqRepoGit.toLowerCase() !== `${target.repo}.git`.toLowerCase()
    ) {
      return c.json({ error: "Repository path does not match project repository" }, 403);
    }

    const rest = restSegments.join("/");
    const method = c.req.method.toUpperCase();

    const isAllowedSmartGitPath =
      rest === "info/refs" ||
      rest === "git-upload-pack" ||
      rest === "git-receive-pack" ||
      ((method === "GET" || method === "HEAD") && (rest === "HEAD" || rest.startsWith("objects/")));
    if (!isAllowedSmartGitPath) {
      return c.json({ error: "Forbidden git subpath" }, 403);
    }

    for (const key of reqUrl.searchParams.keys()) {
      if (key !== "service") {
        return c.json({ error: `Unsupported git query parameter "${key}"` }, 400);
      }
    }
    const services = reqUrl.searchParams.getAll("service");
    if (services.length > 1) {
      return c.json({ error: "Duplicate git service query parameter" }, 400);
    }
    const service = services[0] ?? null;
    if (service !== null && service !== "git-upload-pack" && service !== "git-receive-pack") {
      return c.json({ error: "Unsupported git service" }, 403);
    }
    if (service !== null && rest !== "info/refs") {
      return c.json({ error: "git service parameter is only valid on info/refs" }, 400);
    }

    const isReceivePack = service === "git-receive-pack" || rest === "git-receive-pack";
    if (method === "POST" && rest !== "git-upload-pack" && rest !== "git-receive-pack") {
      return c.json({ error: "Forbidden git POST endpoint" }, 403);
    }

    if (isReceivePack) {
      if (authResult.kind === "sandbox") {
        return c.json({ error: "Sandbox token lacks git:push scope" }, 403);
      }
      if (!authResult.claims.scopes.includes("git:push")) {
        return c.json({ error: "Run token lacks git:push scope" }, 403);
      }
      if (!authResult.claims.allowedBranch || /[\s\0]/.test(authResult.claims.allowedBranch)) {
        return c.json({ error: "Run token has no valid allowedBranch for push" }, 403);
      }
    } else if (!authResult.claims.scopes.includes("git:read")) {
      return c.json({ error: "Token lacks git:read scope" }, 403);
    }

    let forwardBody: Buffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try {
        forwardBody = await readBodyWithLimit(c.req.raw, maxReceivePackBytes);
      } catch (err) {
        if (err instanceof HttpError) {
          return jsonWithStatus({ error: err.message }, err.status);
        }
        throw err;
      }

      if (isReceivePack && method === "POST") {
        let plainBody = forwardBody;
        const encoding = (c.req.header("content-encoding") ?? "").trim().toLowerCase();
        if (encoding === "gzip" || encoding === "x-gzip") {
          try {
            plainBody = zlib.gunzipSync(forwardBody, { maxOutputLength: maxReceivePackBytes });
          } catch (err) {
            const errCode =
              typeof err === "object" && err !== null && "code" in err
                ? (err as { code?: unknown }).code
                : undefined;
            if (errCode === "ERR_BUFFER_TOO_LARGE") {
              return c.json({ error: `Decompressed git-receive-pack body exceeds ${maxReceivePackBytes} byte limit` }, 413);
            }
            return c.json({ error: "Invalid gzipped git-receive-pack body" }, 400);
          }
        } else if (encoding !== "" && encoding !== "identity") {
          return c.json({ error: `Unsupported Content-Encoding "${encoding}" for git-receive-pack` }, 415);
        }

        let updates: GitRefUpdate[];
        try {
          updates = parseGitReceivePackRefs(plainBody);
        } catch (err) {
          if (err instanceof HttpError) {
            return jsonWithStatus({ error: err.message }, err.status);
          }
          throw err;
        }

        if (updates.length === 0) {
          return c.json({ error: "Empty git-receive-pack ref-update list" }, 400);
        }

        if (authResult.kind !== "run" || !authResult.claims.allowedBranch) {
          return c.json({ error: "Forbidden git receive-pack" }, 403);
        }
        const allowedRef = `refs/heads/${authResult.claims.allowedBranch}`;
        for (const update of updates) {
          if (update.refName !== allowedRef) {
            return c.json(
              { error: `Push to ref "${update.refName}" is forbidden; only "${allowedRef}" is allowed` },
              403,
            );
          }
          if (/^0+$/.test(update.newSha)) {
            return c.json({ error: `Ref deletion on "${update.refName}" is forbidden` }, 403);
          }
        }
      }
    }

    const upstreamQuery = service ? `?service=${encodeURIComponent(service)}` : "";
    const upstreamUrl = `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}.git/${rest}${upstreamQuery}`;
    const upstreamHeaders = new Headers();
    upstreamHeaders.set(
      "authorization",
      `Basic ${Buffer.from(`x-access-token:${target.githubToken}`, "utf8").toString("base64")}`,
    );

    for (const name of ["content-type", "content-encoding", "accept", "accept-encoding", "git-protocol", "user-agent"]) {
      const val = c.req.header(name);
      if (val) upstreamHeaders.set(name, val);
    }

    const gitSecrets = [target.githubToken, runJwt];
    try {
      const upstreamRes = await fetchFn(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: forwardBody ? new Uint8Array(forwardBody) : undefined,
        redirect: "manual",
        signal: c.req.raw.signal,
      });
      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        await upstreamRes.body?.cancel().catch(() => undefined);
        return c.json({ error: "Git upstream redirect is not allowed" }, 502);
      }
      const respHeaders = buildSafeResponseHeaders(upstreamRes.headers);
      return new Response(wrapSafeResponseStream(upstreamRes.body, gitSecrets), {
        status: upstreamRes.status,
        headers: respHeaders,
      });
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), gitSecrets);
      return c.json({ error: `Git upstream error: ${safeErr}` }, 502);
    }
  });

  /**
   * Usage accounting for one proxied LLM response.
   * - Run token: billed to that run.
   * - Sandbox token: billed to the sandbox's single active run when there is
   *   exactly one; otherwise reported as unattributed against the sandbox/task.
   * Metering gaps (aborted stream, no usage block, oversized body) are always
   * reported through `onUnattributedProxyUsage` instead of being dropped.
   */
  const buildLlmUsageMeter = (
    authResult: { kind: "run"; claims: RunTokenClaims } | { kind: "sandbox"; claims: SandboxTokenClaims },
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

    let authResult: { kind: "run"; claims: RunTokenClaims } | { kind: "sandbox"; claims: SandboxTokenClaims };
    try {
      authResult = verifyRunOrSandbox(runJwt);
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
      const inactive = await rejectIfRunInactive(authResult.claims.runId);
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
        const buf = await readBodyWithLimit(c.req.raw, maxReceivePackBytes);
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

    let authResult: { kind: "run"; claims: RunTokenClaims } | { kind: "sandbox"; claims: SandboxTokenClaims };
    try {
      authResult = verifyRunOrSandbox(runJwt);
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
      const inactive = await rejectIfRunInactive(authResult.claims.runId);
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
        bodyBytes = await readBodyWithLimit(c.req.raw, maxReceivePackBytes);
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

  // ---- Sandbox control-plane routes -----------------------------------------
  const keepaliveMs = deps.streamKeepaliveMs ?? 20_000;

  router.get("/internal/sandboxes/:sandboxId/spec", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:bootstrap")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const spec = await deps.sandbox.getBootstrapSpec(sandboxId);
    if (!spec) {
      return c.json({ error: "SandboxBootstrapSpec not found" }, 404);
    }
    return c.json(spec, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/ready", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:heartbeat")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;
    const parsed = SandboxReadyPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.sandboxId !== sandboxId) {
      return c.json({ error: "Sandbox ready sandboxId mismatch" }, 400);
    }
    const accepted = await deps.sandbox.onSandboxReady(sandboxId, parsed.data);
    if (!accepted) {
      return c.json({ error: "Sandbox not found or stopped" }, 404);
    }
    return c.json({ ok: true }, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/heartbeat", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:heartbeat")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;
    const parsed = SandboxHeartbeatPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.sandboxId !== sandboxId) {
      return c.json({ error: "Sandbox heartbeat sandboxId mismatch" }, 400);
    }
    const accepted = await deps.sandbox.onSandboxHeartbeat(sandboxId, parsed.data);
    if (!accepted) {
      return c.json({ error: "Sandbox not found or stopped" }, 404);
    }
    return c.json({ ok: true }, 200);
  });

  router.get("/internal/sandboxes/:sandboxId/stream", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:stream")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const active = await deps.sandbox.isSandboxActive(sandboxId);
    if (!active) {
      return c.json({ error: "Sandbox is not active" }, 404);
    }

    const sandboxDeps = deps.sandbox;
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let open = true;
      let finishResolver: (() => void) | null = null;
      const donePromise = new Promise<void>((resolve) => {
        finishResolver = resolve;
      });
      const finish = () => {
        if (!open) return;
        open = false;
        finishResolver?.();
      };

      const detach = sandboxDeps.attachStream(sandboxId, {
        send: async (cmd) => {
          if (!open) throw new Error("Stream closed");
          await stream.writeSSE({ event: "command", data: JSON.stringify(cmd) });
        },
        close: () => {
          finish();
        },
      });

      stream.onAbort(() => {
        detach();
        finish();
      });

      await stream.write(": connected\n\n").catch(() => finish());

      const keepaliveTimer = setInterval(() => {
        if (!open) return;
        void stream.write(": keepalive\n\n").catch(() => finish());
      }, keepaliveMs);
      keepaliveTimer.unref?.();

      try {
        await donePromise;
      } finally {
        clearInterval(keepaliveTimer);
        detach();
        await stream.close().catch(() => undefined);
      }
    });
  });

  router.post("/internal/sandboxes/:sandboxId/token/refresh", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:refresh")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const refreshed = await deps.sandbox.refreshSandboxToken(sandboxId);
    if (!refreshed) {
      return c.json({ error: "Sandbox is not active" }, 403);
    }
    return c.json(refreshed, 200);
  });

  router.post("/internal/sandboxes/:sandboxId/runs/:runId/token/refresh", async (c) => {
    const auth = verifySandboxBearer(c);
    if (auth instanceof Response) return auth;
    const sandboxId = c.req.param("sandboxId");
    const runId = c.req.param("runId");
    if (auth.claims.sandboxId !== sandboxId || !auth.claims.scopes.includes("sandbox:refresh")) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!deps.sandbox) {
      return c.json({ error: "Sandbox control-plane not enabled" }, 404);
    }
    const refreshed = await deps.sandbox.refreshRunToken(sandboxId, runId);
    if (!refreshed) {
      return c.json({ error: "Run or sandbox is not active" }, 403);
    }
    return c.json(refreshed, 200);
  });

  return router;
}

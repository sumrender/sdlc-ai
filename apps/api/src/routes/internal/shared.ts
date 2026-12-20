import type { Context, Hono } from "hono";
import {
  redactSecrets,
  type ProjectConfigV3,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
  type SandboxHeartbeatPayload,
  type SandboxReadyPayload,
} from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import {
  RunTokenError,
  verifyRunToken,
  verifySandboxToken,
  type RunTokenClaims,
  type RunTokenSecret,
  type SandboxTokenClaims,
} from "../../execution/run-tokens.js";
import { isRunUsable, type RunLiveness } from "../../security/run-liveness.js";
import { readBodyWithLimit } from "../body.js";

export const DEFAULT_MAX_GIT_RECEIVE_PACK_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_MAX_WORKER_BATCH_BYTES = 4 * 1024 * 1024; // log / chat batches
export const DEFAULT_MAX_CONTROL_JSON_BYTES = 1024 * 1024; // complete / state / ready / heartbeat payloads
export const DEFAULT_RUN_COMPLETION_GRACE_MS = 60_000;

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

export type VerifiedRunOrSandbox =
  | { kind: "run"; claims: RunTokenClaims }
  | { kind: "sandbox"; claims: SandboxTokenClaims };

export function jsonWithStatus(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function extractBasicPassword(header: string | undefined): string | null {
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
export function parseSafeSubPathSegments(rawSubPath: string): string[] | null {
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

export function wrapSafeResponseStream(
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

export function buildSafeResponseHeaders(upstreamHeaders: Headers, extra?: Record<string, string>): Headers {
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

export function verifyBearer(
  c: Context,
  runTokenSecret: RunTokenSecret,
): { token: string; claims: RunTokenClaims } | Response {
  const token = extractBearerToken(c.req.header("authorization"));
  if (!token) {
    return c.json({ error: "Missing Bearer run token" }, 401);
  }
  try {
    const claims = verifyRunToken(token, runTokenSecret);
    return { token, claims };
  } catch (err) {
    const msg = err instanceof RunTokenError ? err.message : "Invalid run token";
    return c.json({ error: msg }, 401);
  }
}

export function verifySandboxBearer(
  c: Context,
  runTokenSecret: RunTokenSecret,
): { token: string; claims: SandboxTokenClaims } | Response {
  const token = extractBearerToken(c.req.header("authorization"));
  if (!token) {
    return c.json({ error: "Missing Bearer sandbox token" }, 401);
  }
  try {
    const claims = verifySandboxToken(token, runTokenSecret);
    return { token, claims };
  } catch (err) {
    const msg = err instanceof RunTokenError ? err.message : "Invalid sandbox token";
    return c.json({ error: msg }, 401);
  }
}

export function verifyRunOrSandbox(jwt: string, runTokenSecret: RunTokenSecret): VerifiedRunOrSandbox {
  try {
    return { kind: "run", claims: verifyRunToken(jwt, runTokenSecret) };
  } catch {
    return { kind: "sandbox", claims: verifySandboxToken(jwt, runTokenSecret) };
  }
}

/** Reads a JSON body under `maxBytes`; returns a ready 400/413 response on failure. */
export async function readLimitedJson(
  c: Context,
  maxBytes: number,
  invalidMessage = "Request body must be valid JSON",
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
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
}

/**
 * Binds a run token to the liveness of its run: a token for a completed,
 * failed, timed-out or cancelled run is refused even though its `exp` has
 * not passed. `graceMs` keeps final uploads working right after the run ends.
 */
export async function rejectIfRunInactive(
  getRunLiveness: ((runId: string) => Promise<RunLiveness>) | undefined,
  runId: string,
  graceMs = 0,
): Promise<Response | null> {
  if (!getRunLiveness) return null;
  const liveness = await getRunLiveness(runId);
  if (isRunUsable(liveness, graceMs, Date.now())) return null;
  return jsonWithStatus({ error: "Run is not active", code: "RUN_NOT_ACTIVE" }, 403);
}

export function attachInternalErrorHandler(router: Hono): void {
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
}

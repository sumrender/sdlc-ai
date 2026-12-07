import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { RunTokenSecret } from "../execution/run-tokens.js";

export const PREVIEW_COOKIE_NAME = "__sdlc_preview";
export const PREVIEW_AUTH_CALLBACK_PATH = "/__sdlc_preview_auth";
export const MAX_DNS_LABEL_LENGTH = 63;
export const PREVIEW_TASK_SLUG_RE = /^[a-z0-9]{6,16}$/;
export const PREVIEW_HOST_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PREVIEW_SLUG_RE = PREVIEW_HOST_SLUG_RE;

const DEFAULT_TICKET_TTL_SEC = 60;

export interface PreviewHostConfig {
  baseDomain: string;
  hostPrefix: string;
  scheme?: "http" | "https";
  port?: number;
}

export function isValidPreviewHostSlug(slug: string, hostPrefix: string): boolean {
  const cleanSlug = slug.trim().toLowerCase();
  const cleanPrefix = hostPrefix.trim().toLowerCase();
  if (!PREVIEW_HOST_SLUG_RE.test(cleanSlug)) return false;
  return cleanPrefix.length + cleanSlug.length <= MAX_DNS_LABEL_LENGTH;
}

export const PreviewTicketClaimsSchema = z.object({
  kind: z.literal("ticket"),
  orgId: z.string().min(1),
  previewId: z.string().min(1),
  slug: z.string().min(1).max(MAX_DNS_LABEL_LENGTH).regex(PREVIEW_HOST_SLUG_RE),
  taskId: z.string().min(1).nullable(),
  exp: z.number().int().positive(),
});
export type PreviewTicketClaims = z.infer<typeof PreviewTicketClaimsSchema>;

export const PreviewCookieClaimsSchema = z.object({
  kind: z.literal("session"),
  orgId: z.string().min(1),
  previewId: z.string().min(1),
  slug: z.string().min(1).max(MAX_DNS_LABEL_LENGTH).regex(PREVIEW_HOST_SLUG_RE),
  taskId: z.string().min(1).nullable(),
  exp: z.number().int().positive(),
});
export type PreviewCookieClaims = z.infer<typeof PreviewCookieClaimsSchema>;

const PreviewTokenClaimsSchema = z.discriminatedUnion("kind", [
  PreviewTicketClaimsSchema,
  PreviewCookieClaimsSchema,
]);

export type PreviewTokenClaims = z.infer<typeof PreviewTokenClaimsSchema>;

export function derivePreviewSigningKey(runTokenSecret: RunTokenSecret): Buffer {
  const key = typeof runTokenSecret === "string" ? Buffer.from(runTokenSecret, "utf8") : runTokenSecret;
  if (key.length === 0) {
    throw new Error("Run token secret must not be empty");
  }
  return createHmac("sha256", key).update("preview-session").digest();
}

function encodeB64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeB64UrlJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function signClaims(signingKey: Buffer, claims: PreviewTokenClaims): string {
  const payload = encodeB64UrlJson(claims);
  const sig = createHmac("sha256", signingKey).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyClaims(
  signingKey: Buffer,
  token: string,
  expectedKind: "ticket" | "session",
  nowMs = Date.now(),
): PreviewTokenClaims | null {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf(".")) return null;

  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payload || !sig) return null;

  const expectedSig = createHmac("sha256", signingKey).update(payload).digest();
  const actualSig = Buffer.from(sig, "base64url");
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }

  const parsed = PreviewTokenClaimsSchema.safeParse(decodeB64UrlJson(payload));
  if (!parsed.success || parsed.data.kind !== expectedKind) {
    return null;
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (parsed.data.exp <= nowSec) {
    return null;
  }

  return parsed.data;
}

export function signPreviewTicket(
  signingKey: Buffer,
  input: { orgId: string; previewId: string; slug: string; taskId: string | null; ttlSec?: number; nowMs?: number },
): string {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  return signClaims(signingKey, {
    kind: "ticket",
    orgId: input.orgId,
    previewId: input.previewId,
    slug: input.slug,
    taskId: input.taskId,
    exp: nowSec + (input.ttlSec ?? DEFAULT_TICKET_TTL_SEC),
  });
}

export function verifyPreviewTicket(
  signingKey: Buffer,
  token: string,
  nowMs = Date.now(),
): PreviewTokenClaims | null {
  return verifyClaims(signingKey, token, "ticket", nowMs);
}

export function signPreviewCookie(
  signingKey: Buffer,
  input: { orgId: string; previewId: string; slug: string; taskId: string | null; expSec: number },
): string {
  return signClaims(signingKey, {
    kind: "session",
    orgId: input.orgId,
    previewId: input.previewId,
    slug: input.slug,
    taskId: input.taskId,
    exp: input.expSec,
  });
}

export function verifyPreviewCookie(
  signingKey: Buffer,
  token: string,
  nowMs = Date.now(),
): PreviewTokenClaims | null {
  return verifyClaims(signingKey, token, "session", nowMs);
}

export function resolvePreviewHostConfig(env: {
  PREVIEW_BASE_DOMAIN?: string;
  PREVIEW_HOST_PREFIX: string;
  PREVIEW_SCHEME?: "http" | "https";
  PORT: number;
}): PreviewHostConfig {
  const baseDomain = (env.PREVIEW_BASE_DOMAIN?.trim() || "localhost").toLowerCase();
  const hostPrefix = env.PREVIEW_HOST_PREFIX.trim().toLowerCase();
  const scheme = env.PREVIEW_SCHEME ?? (baseDomain === "localhost" || baseDomain === "127.0.0.1" ? "http" : "https");
  return {
    baseDomain,
    hostPrefix,
    scheme,
    port: env.PORT,
  };
}

export function buildPreviewOrigin(slug: string, config: PreviewHostConfig): string {
  const baseDomain = config.baseDomain.toLowerCase();
  const scheme = config.scheme ?? (baseDomain === "localhost" || baseDomain === "127.0.0.1" ? "http" : "https");
  const host = `${config.hostPrefix.toLowerCase()}${slug.toLowerCase()}.${baseDomain}`;
  const includePort =
    (baseDomain === "localhost" || baseDomain === "127.0.0.1") &&
    config.port !== undefined &&
    config.port !== 80 &&
    config.port !== 443;
  return `${scheme}://${host}${includePort ? `:${config.port}` : ""}`;
}

export function buildPreviewUrl(slug: string, exposePath: string, config: PreviewHostConfig): string {
  const origin = buildPreviewOrigin(slug, config);
  const normPath = exposePath.startsWith("/") ? exposePath : `/${exposePath}`;
  return `${origin}${normPath}`;
}

export function parsePreviewSlugFromHost(
  hostHeader: string | undefined,
  config: Pick<PreviewHostConfig, "baseDomain" | "hostPrefix">,
): string | null {
  if (!hostHeader) return null;
  const host = hostHeader.trim().toLowerCase().replace(/:\d+$/, "");
  const prefix = config.hostPrefix.toLowerCase();
  const suffix = `.${config.baseDomain.toLowerCase()}`;

  if (!host.startsWith(prefix) || !host.endsWith(suffix)) {
    return null;
  }
  const slug = host.slice(prefix.length, host.length - suffix.length);
  if (!isValidPreviewHostSlug(slug, prefix)) {
    return null;
  }
  return slug;
}

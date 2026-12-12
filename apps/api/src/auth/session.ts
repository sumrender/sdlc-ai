import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { sessions, users, type SessionRow, type UserRow } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;
const DEFAULT_STATE_TTL_SEC = 600;
const DEFAULT_SESSION_TTL_DAYS = 14;

/**
 * Absolute maximum session lifetime, measured from creation. Sliding renewal never extends a
 * session past this, so a continuously used (or stolen) cookie still forces a fresh sign-in.
 */
export const SESSION_ABSOLUTE_MAX_DAYS = 30;

/** Hard expiry for a session created at `createdAt` (never shorter than the configured idle TTL). */
export function sessionAbsoluteExpiry(createdAt: Date, ttlDays: number, maxLifetimeDays?: number): Date {
  const maxDays = maxLifetimeDays ?? Math.max(SESSION_ABSOLUTE_MAX_DAYS, ttlDays);
  return new Date(createdAt.getTime() + maxDays * DAY_MS);
}

export function sessionCookieName(controlPlaneUrl: string): string {
  return controlPlaneUrl.startsWith("https://") ? "__Host-sdlc_session" : "sdlc_session";
}

export function oauthStateCookieName(controlPlaneUrl: string): string {
  return controlPlaneUrl.startsWith("https://") ? "__Host-sdlc_oauth_state" : "sdlc_oauth_state";
}

export interface CookieOptions {
  maxAgeSec: number;
  https: boolean;
}

export function buildCookieHeader(name: string, value: string, opts: CookieOptions): string {
  const maxAge = Math.max(0, Math.floor(opts.maxAgeSec));
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (opts.https) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;

  for (const segment of cookieHeader.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (!name) continue;
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    try {
      map.set(name, decodeURIComponent(rawVal));
    } catch {
      map.set(name, rawVal);
    }
  }
  return map;
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export interface CreateSessionInput {
  userId: string;
  activeOrgId: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
  ttlDays: number;
  now?: Date;
}

export async function createSession(
  dbScope: DbScope,
  input: CreateSessionInput,
): Promise<{ session: SessionRow; rawToken: string }> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + input.ttlDays * DAY_MS);

  const session = await dbScope.system().transaction(async (tx) => {
    const [inserted] = await tx
      .insert(sessions)
      .values({
        userId: input.userId,
        tokenHash,
        activeOrgId: input.activeOrgId,
        userAgent: input.userAgent ?? null,
        ipAddress: input.ipAddress ?? null,
        expiresAt,
        lastSeenAt: now,
        createdAt: now,
      })
      .returning();
    if (!inserted) {
      throw new Error("Failed to insert session");
    }
    return inserted;
  });

  return { session, rawToken };
}

export interface ResolveSessionOptions {
  ttlDays?: number;
  /** Overrides the absolute lifetime cap (days from creation). Defaults to `SESSION_ABSOLUTE_MAX_DAYS`. */
  maxLifetimeDays?: number;
  now?: Date;
}

export async function resolveSession(
  dbScope: DbScope,
  rawToken: string,
  options?: ResolveSessionOptions,
): Promise<{ session: SessionRow; user: UserRow } | null> {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const now = options?.now ?? new Date();

  return dbScope.system().transaction(async (tx) => {
    const [row] = await tx
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.tokenHash, tokenHash))
      .limit(1);

    if (!row) return null;
    if (row.session.revokedAt !== null) return null;
    if (row.session.expiresAt.getTime() <= now.getTime()) return null;

    const ttlDays = options?.ttlDays ?? DEFAULT_SESSION_TTL_DAYS;
    const absoluteExpiresAt = sessionAbsoluteExpiry(row.session.createdAt, ttlDays, options?.maxLifetimeDays);
    if (absoluteExpiresAt.getTime() <= now.getTime()) return null;

    let session = row.session;
    if (now.getTime() - session.lastSeenAt.getTime() >= LAST_SEEN_THROTTLE_MS) {
      const slidingExpiresAt = new Date(now.getTime() + ttlDays * DAY_MS);
      const extendedExpiresAt =
        slidingExpiresAt.getTime() > session.expiresAt.getTime() ? slidingExpiresAt : session.expiresAt;
      // Sliding renewal is clamped to the absolute cap.
      const nextExpiresAt =
        extendedExpiresAt.getTime() > absoluteExpiresAt.getTime() ? absoluteExpiresAt : extendedExpiresAt;

      const [updated] = await tx
        .update(sessions)
        .set({ lastSeenAt: now, expiresAt: nextExpiresAt })
        .where(eq(sessions.id, session.id))
        .returning();
      if (updated) {
        session = updated;
      }
    }

    return { session, user: row.user };
  });
}

export async function revokeSession(dbScope: DbScope, rawToken: string, now = new Date()): Promise<void> {
  if (!rawToken) return;
  const tokenHash = hashToken(rawToken);
  await dbScope.system().transaction(async (tx) => {
    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(eq(sessions.tokenHash, tokenHash));
  });
}

export async function revokeAllUserSessions(dbScope: DbScope, userId: string, now = new Date()): Promise<void> {
  await dbScope.system().transaction(async (tx) => {
    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(eq(sessions.userId, userId));
  });
}

export async function updateSessionActiveOrg(dbScope: DbScope, sessionId: string, orgId: string): Promise<void> {
  await dbScope.system().transaction(async (tx) => {
    await tx
      .update(sessions)
      .set({ activeOrgId: orgId })
      .where(eq(sessions.id, sessionId));
  });
}

const StateHeaderSchema = z.object({
  alg: z.literal("HS256"),
  typ: z.literal("JWT").optional(),
});

const StatePayloadBaseSchema = z
  .object({
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .passthrough();

function normalizeSecret(secret: string | Buffer): Buffer {
  const key = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  if (key.length === 0) {
    throw new Error("State signing secret must not be empty");
  }
  return key;
}

export function signStateToken<T extends Record<string, unknown>>(
  payload: T,
  secret: string | Buffer,
  ttlSec = DEFAULT_STATE_TTL_SEC,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const key = normalizeSecret(secret);
  const claims = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = createHmac("sha256", key).update(signingInput).digest("base64url");
  return `${signingInput}.${sigB64}`;
}

export function verifyStateToken<T extends Record<string, unknown> = Record<string, unknown>>(
  token: string,
  secret: string | Buffer,
  nowSec = Math.floor(Date.now() / 1000),
): (T & { iat: number; exp: number }) | null {
  const key = normalizeSecret(secret);
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return null;
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(headerB64) || !/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return null;
  }

  let headerJson: unknown;
  let payloadJson: unknown;
  try {
    headerJson = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as unknown;
    payloadJson = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }

  if (!StateHeaderSchema.safeParse(headerJson).success) {
    return null;
  }

  const expectedSig = createHmac("sha256", key).update(`${headerB64}.${payloadB64}`).digest();
  const actualSig = Buffer.from(sigB64, "base64url");
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }

  const parsed = StatePayloadBaseSchema.safeParse(payloadJson);
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.exp <= nowSec) {
    return null;
  }

  return parsed.data as T & { iat: number; exp: number };
}

export function sanitizeReturnTo(raw: string | undefined): string {
  if (typeof raw !== "string" || raw.length === 0) return "/";
  if (/[\x00-\x1f\x7f]/.test(raw)) return "/";
  if (!raw.startsWith("/")) return "/";
  if (raw.startsWith("//") || raw.startsWith("/\\")) return "/";
  return raw;
}

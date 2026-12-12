import net from "node:net";
import type { Context, MiddlewareHandler } from "hono";

export interface RateLimiterOptions {
  /** Maximum requests per key within one window. */
  max: number;
  windowMs: number;
  /** Upper bound on tracked keys; oldest entries are evicted past this. */
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** Seconds until the current window resets (>= 1 when blocked). */
  retryAfterSec: number;
}

interface WindowEntry {
  windowStart: number;
  count: number;
}

const DEFAULT_MAX_KEYS = 50_000;

/**
 * In-process fixed-window rate limiter with a bounded key map.
 *
 * State lives in this process only: with more than one API task behind the
 * load balancer each task enforces its own budget, so the effective limit is
 * `max * taskCount`. Move to a shared store (Redis/Postgres) before scaling out.
 */
export class RateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, WindowEntry>();

  constructor(options: RateLimiterOptions) {
    this.max = Math.max(1, Math.trunc(options.max));
    this.windowMs = Math.max(1, Math.trunc(options.windowMs));
    this.maxKeys = Math.max(1, Math.trunc(options.maxKeys ?? DEFAULT_MAX_KEYS));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  consume(key: string): RateLimitDecision {
    const now = this.now();
    let entry = this.entries.get(key);
    if (entry && now - entry.windowStart >= this.windowMs) {
      this.entries.delete(key);
      entry = undefined;
    }

    if (!entry) {
      this.evictIfFull(now);
      entry = { windowStart: now, count: 0 };
      // Map preserves insertion order, so the first keys are always the oldest windows.
      this.entries.set(key, entry);
    }

    const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000));
    if (entry.count >= this.max) {
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    entry.count += 1;
    return { allowed: true, remaining: this.max - entry.count, retryAfterSec };
  }

  private evictIfFull(now: number): void {
    if (this.entries.size < this.maxKeys) return;
    // First drop expired windows (insertion order == window start order).
    for (const [key, entry] of this.entries) {
      if (now - entry.windowStart < this.windowMs) break;
      this.entries.delete(key);
    }
    // Still full: evict the oldest live windows to stay bounded.
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

function normalizeIp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  // "[::1]:1234" or "1.2.3.4:1234" (some proxies append the port).
  const bracketed = candidate.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed?.[1]) {
    candidate = bracketed[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  }
  if (net.isIP(candidate) === 0) return null;
  const lower = candidate.toLowerCase();
  return lower.startsWith("::ffff:") && net.isIPv4(lower.slice(7)) ? lower.slice(7) : lower;
}

interface NodeBindings {
  incoming?: { socket?: { remoteAddress?: string } };
}

function socketAddress(c: Context): string | null {
  const bindings = c.env as NodeBindings | undefined;
  return normalizeIp(bindings?.incoming?.socket?.remoteAddress);
}

/**
 * Resolves the client IP for rate limiting.
 *
 * The ALB appends the address it accepted the connection from as the LAST
 * `X-Forwarded-For` entry; anything to its left is client-supplied and
 * spoofable. `trustedProxyHops` is the number of trusted proxies in front of
 * the API (1 = ALB only), so the client is the Nth entry from the right.
 * Falls back to the socket address when the header is absent or malformed.
 */
export function resolveClientIp(c: Context, trustedProxyHops = 1): string | null {
  const hops = Math.max(0, Math.trunc(trustedProxyHops));
  if (hops > 0) {
    const forwarded = c.req.header("x-forwarded-for");
    if (forwarded) {
      const parts = forwarded
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      const picked = parts[Math.max(0, parts.length - hops)];
      const ip = normalizeIp(picked);
      if (ip) return ip;
    }
  }
  return socketAddress(c);
}

export interface RateLimitMiddlewareOptions {
  limiter: RateLimiter;
  /** Namespaces keys so several route groups can share one client identity. */
  scope: string;
  trustedProxyHops?: number;
}

/**
 * Rejects with 429 + `Retry-After` once a client IP exceeds the limiter budget.
 * Requests with no determinable client address (in-process `app.request()` in
 * tests; never the case for a real socket) are not limited.
 */
export function rateLimit(options: RateLimitMiddlewareOptions): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method.toUpperCase() === "OPTIONS") {
      return next();
    }
    const ip = resolveClientIp(c, options.trustedProxyHops ?? 1);
    if (!ip) {
      return next();
    }
    const decision = options.limiter.consume(`${options.scope}:${ip}`);
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSec));
      return c.json({ error: "Too many requests", code: "RATE_LIMITED" }, 429);
    }
    return next();
  };
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { rateLimit, RateLimiter, resolveClientIp } from "./rate-limit.js";

describe("RateLimiter", () => {
  it("allows `max` requests per window, then blocks with a Retry-After until the window resets", () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({ max: 3, windowMs: 60_000, now: () => now });
    assert.deepEqual(
      [1, 2, 3].map(() => limiter.consume("a").allowed),
      [true, true, true],
    );
    now += 15_000;
    const blocked = limiter.consume("a");
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSec, 45);
    assert.equal(limiter.consume("b").allowed, true, "other keys are independent");

    now += 45_000;
    assert.equal(limiter.consume("a").allowed, true, "window reset");
  });

  it("keeps the key map bounded, evicting expired then oldest entries", () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 1, windowMs: 1_000, maxKeys: 3, now: () => now });
    limiter.consume("k1");
    limiter.consume("k2");
    limiter.consume("k3");
    assert.equal(limiter.size, 3);
    limiter.consume("k4");
    assert.equal(limiter.size, 3, "oldest live entry evicted to stay bounded");
    assert.equal(limiter.consume("k4").allowed, false);

    now += 5_000;
    limiter.consume("k5");
    assert.equal(limiter.size, 1, "expired entries are dropped first");

    for (let i = 0; i < 10_000; i += 1) limiter.consume(`flood-${i}`);
    assert.equal(limiter.size, 3);
  });
});

describe("resolveClientIp / rateLimit middleware", () => {
  function buildApp(max: number, trustedProxyHops = 1) {
    const app = new Hono<{ Bindings: { incoming?: { socket: { remoteAddress: string } } } }>();
    const seenIps: Array<string | null> = [];
    app.use("*", async (c, next) => {
      seenIps.push(resolveClientIp(c, trustedProxyHops));
      await next();
    });
    app.use("*", rateLimit({ limiter: new RateLimiter({ max, windowMs: 60_000 }), scope: "t", trustedProxyHops }));
    app.all("*", (c) => c.json({ ok: true }));
    return { app, seenIps };
  }

  it("uses the entry the ALB appended (rightmost), ignoring client-supplied spoofed entries", async () => {
    const { app, seenIps } = buildApp(2);
    const hit = (xff: string) => app.request("/x", { headers: { "x-forwarded-for": xff } });

    assert.equal((await hit("1.1.1.1, 198.51.100.7")).status, 200);
    // Attacker rotates the spoofable left-most entry: still the same client.
    assert.equal((await hit("2.2.2.2, 198.51.100.7")).status, 200);
    const blocked = await hit("3.3.3.3, 198.51.100.7");
    assert.equal(blocked.status, 429);
    assert.deepEqual(await blocked.json(), { error: "Too many requests", code: "RATE_LIMITED" });
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(retryAfter >= 1 && retryAfter <= 60);
    assert.deepEqual(seenIps, ["198.51.100.7", "198.51.100.7", "198.51.100.7"]);

    // A different real client is unaffected.
    assert.equal((await hit("198.51.100.8")).status, 200);
  });

  it("falls back to the socket address, normalizes IPv4-mapped IPv6, and honours trusted hop count", async () => {
    const { app, seenIps } = buildApp(1, 0);
    const env = { incoming: { socket: { remoteAddress: "::ffff:203.0.113.9" } } };
    assert.equal((await app.request("/x", { headers: { "x-forwarded-for": "9.9.9.9" } }, env)).status, 200);
    assert.equal((await app.request("/x", {}, env)).status, 429);
    assert.deepEqual(seenIps, ["203.0.113.9", "203.0.113.9"]);

    const twoHops = buildApp(5, 2);
    await twoHops.app.request("/x", { headers: { "x-forwarded-for": "6.6.6.6, 198.51.100.20, 10.0.0.1" } });
    assert.deepEqual(twoHops.seenIps, ["198.51.100.20"]);
  });

  it("does not limit when no client address can be determined, and never limits CORS preflights", async () => {
    const { app } = buildApp(1);
    assert.equal((await app.request("/x")).status, 200);
    assert.equal((await app.request("/x")).status, 200);

    const xff = { "x-forwarded-for": "198.51.100.30" };
    assert.equal((await app.request("/x", { headers: xff })).status, 200);
    assert.equal((await app.request("/x", { method: "OPTIONS", headers: xff })).status, 200);
    assert.equal((await app.request("/x", { headers: xff })).status, 429);
  });
});

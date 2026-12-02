import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPreviewOrigin,
  buildPreviewUrl,
  derivePreviewSigningKey,
  parsePreviewSlugFromHost,
  signPreviewCookie,
  signPreviewTicket,
  verifyPreviewCookie,
  verifyPreviewTicket,
} from "./tokens.js";

describe("preview tokens and host parsing", () => {
  const key = derivePreviewSigningKey("super-secret-run-key");

  it("signs and verifies short-lived tickets and session cookies, enforcing kind and expiry", () => {
    const now = 1_750_000_000_000;
    const ticket = signPreviewTicket(key, {
      previewId: "prev-1",
      slug: "abcd1234",
      taskId: "task-1",
      ttlSec: 60,
      nowMs: now,
    });

    const okTicket = verifyPreviewTicket(key, ticket, now + 30_000);
    assert.equal(okTicket?.previewId, "prev-1");
    assert.equal(okTicket?.slug, "abcd1234");
    assert.equal(verifyPreviewTicket(key, ticket, now + 61_000), null);
    // Ticket cannot be accepted as a session cookie.
    assert.equal(verifyPreviewCookie(key, ticket, now + 10_000), null);

    const cookie = signPreviewCookie(key, {
      previewId: "prev-1",
      slug: "abcd1234",
      taskId: "task-1",
      expSec: Math.floor(now / 1000) + 1800,
    });
    const okCookie = verifyPreviewCookie(key, cookie, now + 60_000);
    assert.equal(okCookie?.taskId, "task-1");
    assert.equal(verifyPreviewTicket(key, cookie, now + 60_000), null);
    assert.equal(verifyPreviewCookie(key, `${cookie}tamper`, now + 60_000), null);
  });

  it("parses preview-* subdomains strictly and ignores control-plane / nested / invalid hosts", () => {
    const cfg = { baseDomain: "sumrender.in", hostPrefix: "preview-" };
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.sumrender.in", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("PREVIEW-ABC12345.SUMRENDER.IN:443", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("sdlc.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("punjabi.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-foo.bar.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-ab.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.evil.com", cfg), null);
  });

  it("builds preview origins for production HTTPS and local HTTP with port", () => {
    assert.equal(
      buildPreviewOrigin("a1b2c3d4", { baseDomain: "sumrender.in", hostPrefix: "preview-", scheme: "https" }),
      "https://preview-a1b2c3d4.sumrender.in",
    );
    assert.equal(
      buildPreviewUrl("a1b2c3d4", "/app", {
        baseDomain: "localhost",
        hostPrefix: "preview-",
        scheme: "http",
        port: 3998,
      }),
      "http://preview-a1b2c3d4.localhost:3998/app",
    );
  });
});

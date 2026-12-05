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
      orgId: "org-1",
      previewId: "prev-1",
      slug: "abcd1234",
      taskId: "task-1",
      ttlSec: 60,
      nowMs: now,
    });

    const okTicket = verifyPreviewTicket(key, ticket, now + 30_000);
    assert.equal(okTicket?.orgId, "org-1");
    assert.equal(okTicket?.previewId, "prev-1");
    assert.equal(okTicket?.slug, "abcd1234");
    assert.equal(verifyPreviewTicket(key, ticket, now + 61_000), null);
    // Ticket cannot be accepted as a session cookie.
    assert.equal(verifyPreviewCookie(key, ticket, now + 10_000), null);

    const cookie = signPreviewCookie(key, {
      orgId: "org-1",
      previewId: "prev-1",
      slug: "abcd1234",
      taskId: "task-1",
      expSec: Math.floor(now / 1000) + 1800,
    });
    const okCookie = verifyPreviewCookie(key, cookie, now + 60_000);
    assert.equal(okCookie?.orgId, "org-1");
    assert.equal(okCookie?.taskId, "task-1");
    assert.equal(verifyPreviewTicket(key, cookie, now + 60_000), null);
    assert.equal(verifyPreviewCookie(key, `${cookie}tamper`, now + 60_000), null);
  });

  it("parses preview-* subdomains strictly (both task slugs and project slugs) and ignores invalid hosts", () => {
    const cfg = { baseDomain: "sumrender.in", hostPrefix: "preview-" };
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.sumrender.in", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("PREVIEW-ABC12345.SUMRENDER.IN:443", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("preview-meme.sumrender.in", cfg), "meme");
    assert.equal(parsePreviewSlugFromHost("preview-mr.sumrender.in", cfg), "mr");
    assert.equal(parsePreviewSlugFromHost("preview-read-punjabi.sumrender.in", cfg), "read-punjabi");
    assert.equal(parsePreviewSlugFromHost("preview-fit-track-ai.sumrender.in", cfg), "fit-track-ai");
    assert.equal(parsePreviewSlugFromHost("sdlc.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("punjabi.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview--meme.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-meme-.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-a--b.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-foo.bar.sumrender.in", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.evil.com", cfg), null);

    // DNS label length cap: "preview-" (8) + 55 chars = 63 (valid), + 56 chars = 64 (invalid)
    const slug55 = "a".repeat(55);
    const slug56 = "a".repeat(56);
    assert.equal(parsePreviewSlugFromHost(`preview-${slug55}.sumrender.in`, cfg), slug55);
    assert.equal(parsePreviewSlugFromHost(`preview-${slug56}.sumrender.in`, cfg), null);
  });

  it("signs and verifies tickets/cookies for hyphenated and short project slugs", () => {
    const now = 1_750_000_000_000;
    for (const slug of ["mr", "meme", "read-punjabi"]) {
      const ticket = signPreviewTicket(key, {
        orgId: "org-main",
        previewId: "prev-main",
        slug,
        taskId: "task-main",
        ttlSec: 60,
        nowMs: now,
      });
      const parsedTicket = verifyPreviewTicket(key, ticket, now + 10_000);
      assert.equal(parsedTicket?.slug, slug);
      assert.equal(parsedTicket?.orgId, "org-main");

      const cookie = signPreviewCookie(key, {
        orgId: "org-main",
        previewId: "prev-main",
        slug,
        taskId: "task-main",
        expSec: Math.floor(now / 1000) + 1800,
      });
      const parsedCookie = verifyPreviewCookie(key, cookie, now + 10_000);
      assert.equal(parsedCookie?.slug, slug);
      assert.equal(parsedCookie?.orgId, "org-main");
    }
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

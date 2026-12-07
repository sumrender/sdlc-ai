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
    const cfg = { baseDomain: "example.com", hostPrefix: "preview-" };
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.example.com", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("PREVIEW-ABC12345.EXAMPLE.COM:443", cfg), "abc12345");
    assert.equal(parsePreviewSlugFromHost("preview-acme.example.com", cfg), "acme");
    assert.equal(parsePreviewSlugFromHost("preview-ui.example.com", cfg), "ui");
    assert.equal(parsePreviewSlugFromHost("preview-web-app.example.com", cfg), "web-app");
    assert.equal(parsePreviewSlugFromHost("preview-checkout-service.example.com", cfg), "checkout-service");
    assert.equal(parsePreviewSlugFromHost("sdlc.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("app.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview--acme.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-acme-.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-a--b.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-foo.bar.example.com", cfg), null);
    assert.equal(parsePreviewSlugFromHost("preview-abc12345.evil.com", cfg), null);

    // DNS label length cap: "preview-" (8) + 55 chars = 63 (valid), + 56 chars = 64 (invalid)
    const slug55 = "a".repeat(55);
    const slug56 = "a".repeat(56);
    assert.equal(parsePreviewSlugFromHost(`preview-${slug55}.example.com`, cfg), slug55);
    assert.equal(parsePreviewSlugFromHost(`preview-${slug56}.example.com`, cfg), null);
  });

  it("signs and verifies tickets/cookies for hyphenated and short project slugs", () => {
    const now = 1_750_000_000_000;
    for (const slug of ["ui", "acme", "web-app"]) {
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
      buildPreviewOrigin("a1b2c3d4", { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" }),
      "https://preview-a1b2c3d4.example.com",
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

  it("signs and verifies tickets and session cookies for standalone previews (taskId: null)", () => {
    const now = 1_750_000_000_000;
    const ticket = signPreviewTicket(key, {
      orgId: "org-standalone",
      previewId: "prev-standalone",
      slug: "stnd1234",
      taskId: null,
      ttlSec: 60,
      nowMs: now,
    });
    const okTicket = verifyPreviewTicket(key, ticket, now + 10_000);
    assert.equal(okTicket?.orgId, "org-standalone");
    assert.equal(okTicket?.previewId, "prev-standalone");
    assert.equal(okTicket?.taskId, null);

    const cookie = signPreviewCookie(key, {
      orgId: "org-standalone",
      previewId: "prev-standalone",
      slug: "stnd1234",
      taskId: null,
      expSec: Math.floor(now / 1000) + 1800,
    });
    const okCookie = verifyPreviewCookie(key, cookie, now + 60_000);
    assert.equal(okCookie?.orgId, "org-standalone");
    assert.equal(okCookie?.previewId, "prev-standalone");
    assert.equal(okCookie?.taskId, null);
  });
});

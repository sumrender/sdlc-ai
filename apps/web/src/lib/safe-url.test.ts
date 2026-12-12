import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { safeSameOriginPath, sanitizeReturnTo } from "./safe-url";
import { safeAppUrl } from "./task-detail";

const ORIGIN = "https://app.example.com";

describe("sanitizeReturnTo", () => {
  it("keeps same-origin root-relative paths, including query and hash", () => {
    assert.equal(sanitizeReturnTo("/", ORIGIN), "/");
    assert.equal(sanitizeReturnTo("/tasks/abc", ORIGIN), "/tasks/abc");
    assert.equal(sanitizeReturnTo("/projects/x/settings?action=edit-secrets#secrets", ORIGIN), "/projects/x/settings?action=edit-secrets#secrets");
    assert.equal(sanitizeReturnTo("/invite/a%20b", ORIGIN), "/invite/a%20b");
  });

  it("falls back to / for non-strings and empty input", () => {
    for (const raw of [undefined, null, 42, {}, [], ""]) {
      assert.equal(sanitizeReturnTo(raw, ORIGIN), "/");
    }
  });

  it("rejects protocol-relative and backslash variants", () => {
    for (const raw of ["//evil.com", "//evil.com/path", "/\\evil.com", "/\\/evil.com", "\\\\evil.com", "/foo\\bar", "/\\\\evil.com"]) {
      assert.equal(sanitizeReturnTo(raw, ORIGIN), "/", JSON.stringify(raw));
    }
  });

  it("rejects control characters and whitespace anywhere", () => {
    for (const raw of [
      "/\t/evil.com",
      "/\n/evil.com",
      "/\r/evil.com",
      "\t//evil.com",
      " /dashboard",
      "/dashboard ",
      "/a b",
      "/a\u0000b",
      "/a\u007fb",
      "/a\u0085b",
      "/a b",
      "/a b",
    ]) {
      assert.equal(sanitizeReturnTo(raw, ORIGIN), "/", JSON.stringify(raw));
    }
  });

  it("rejects anything with a scheme or without a leading slash", () => {
    for (const raw of [
      "https://evil.com",
      "http://app.example.com/",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,x",
      "mailto:a@b.c",
      "evil.com",
      "tasks/abc",
      "?returnTo=/",
      "#/",
    ]) {
      assert.equal(sanitizeReturnTo(raw, ORIGIN), "/", JSON.stringify(raw));
    }
  });

  it("never returns a protocol-relative path after dot-segment normalisation", () => {
    for (const raw of ["/.//evil.com", "/..//evil.com", "/a/..//evil.com", "/./evil.com/..//x"]) {
      const result = sanitizeReturnTo(raw, ORIGIN);
      assert.ok(result.startsWith("/"), raw);
      assert.ok(!result.startsWith("//"), `${raw} -> ${result}`);
      assert.equal(new URL(result, ORIGIN).origin, ORIGIN, `${raw} -> ${result}`);
    }
  });

  it("normalises dot segments instead of passing them through", () => {
    assert.equal(sanitizeReturnTo("/a/../b", ORIGIN), "/b");
  });

  it("resolves against the given origin, whatever its port or scheme", () => {
    assert.equal(sanitizeReturnTo("/x", "http://127.0.0.1:3999"), "/x");
    assert.equal(sanitizeReturnTo("/x", "not a url"), "/");
  });
});

describe("safeSameOriginPath", () => {
  it("returns null instead of a fallback", () => {
    assert.equal(safeSameOriginPath("//evil.com", { origin: ORIGIN }), null);
    assert.equal(safeSameOriginPath("/ok", { origin: ORIGIN }), "/ok");
  });

  it("can allow plain spaces (percent-encoded in the result) but never other whitespace", () => {
    assert.equal(safeSameOriginPath("/files/my report.html", { origin: ORIGIN, allowSpaces: true }), "/files/my%20report.html");
    assert.equal(safeSameOriginPath("/files/my\treport.html", { origin: ORIGIN, allowSpaces: true }), null);
    assert.equal(safeSameOriginPath("/files/my report.html", { origin: ORIGIN }), null);
  });
});

describe("safeAppUrl", () => {
  it("accepts same-origin API paths and absolute http(s) URLs", () => {
    assert.equal(safeAppUrl("/api/tasks/t1/artifacts/a1/content", ORIGIN), "/api/tasks/t1/artifacts/a1/content");
    assert.equal(safeAppUrl("https://api.example.com/x", ORIGIN), "https://api.example.com/x");
    assert.equal(safeAppUrl("  /api/x  ", ORIGIN), "/api/x");
  });

  it("rejects the open-redirect shapes the old prefix check let through", () => {
    for (const raw of ["/\\evil.com", "/\t/evil.com", "//evil.com", "javascript:alert(1)", "", null, undefined]) {
      assert.equal(safeAppUrl(raw, ORIGIN), null, JSON.stringify(raw));
    }
  });
});

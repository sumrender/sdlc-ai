import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../errors.js";
import {
  MCP_TOKEN_PREFIX,
  assertMcpRole,
  assertProjectAccess,
  assertUnrestrictedAdmin,
  canAccessProject,
  computeExpiryDate,
  extractTokenPrefix,
  generateRawMcpToken,
  hasMcpRole,
  hashMcpToken,
  isTokenActive,
  normalizeProjectIds,
  type AuthenticatedMcpToken,
} from "./tokens.js";

function makeAuth(overrides: Partial<AuthenticatedMcpToken> = {}): AuthenticatedMcpToken {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    name: "test-token",
    tokenPrefix: "sdlc_mcp_12345678",
    role: "write",
    projectIds: null,
    expiresAt: null,
    ...overrides,
  };
}

describe("MCP token crypto and formatting", () => {
  it("generates unique prefixed tokens with stable SHA-256 hashes and prefixes", () => {
    const t1 = generateRawMcpToken();
    const t2 = generateRawMcpToken();
    assert.ok(t1.startsWith(MCP_TOKEN_PREFIX));
    assert.ok(t2.startsWith(MCP_TOKEN_PREFIX));
    assert.notEqual(t1, t2);

    const p1 = extractTokenPrefix(t1);
    assert.equal(p1.length, MCP_TOKEN_PREFIX.length + 8);
    assert.ok(t1.startsWith(p1));

    const h1 = hashMcpToken(t1);
    assert.equal(h1.length, 64);
    assert.equal(h1, hashMcpToken(t1));
    assert.notEqual(h1, hashMcpToken(t2));
  });

  it("normalizes projectIds and computes expiry dates", () => {
    assert.equal(normalizeProjectIds(undefined), null);
    assert.equal(normalizeProjectIds(null), null);
    assert.equal(normalizeProjectIds([]), null);
    assert.deepEqual(normalizeProjectIds(["p1", "p2", "p1"]), ["p1", "p2"]);

    assert.equal(computeExpiryDate(null), null);
    const future = computeExpiryDate(30);
    assert.ok(future instanceof Date);
    assert.ok(future.getTime() > Date.now() + 29 * 24 * 60 * 60 * 1000);
  });

  it("evaluates active status against revocation and expiration", () => {
    const now = 1_700_000_000_000;
    assert.equal(isTokenActive({ revokedAt: null, expiresAt: null }, now), true);
    assert.equal(isTokenActive({ revokedAt: new Date(now - 1000), expiresAt: null }, now), false);
    assert.equal(isTokenActive({ revokedAt: null, expiresAt: new Date(now - 1) }, now), false);
    assert.equal(isTokenActive({ revokedAt: null, expiresAt: new Date(now) }, now), false);
    assert.equal(isTokenActive({ revokedAt: null, expiresAt: new Date(now + 10_000) }, now), true);
  });
});

describe("MCP token authorization helpers", () => {
  it("enforces role hierarchy read < write < admin", () => {
    assert.equal(hasMcpRole("read", "read"), true);
    assert.equal(hasMcpRole("read", "write"), false);
    assert.equal(hasMcpRole("read", "admin"), false);

    assert.equal(hasMcpRole("write", "read"), true);
    assert.equal(hasMcpRole("write", "write"), true);
    assert.equal(hasMcpRole("write", "admin"), false);

    assert.equal(hasMcpRole("admin", "read"), true);
    assert.equal(hasMcpRole("admin", "write"), true);
    assert.equal(hasMcpRole("admin", "admin"), true);
  });

  it("throws 403 HttpError when role is insufficient", () => {
    const reader = makeAuth({ role: "read" });
    assertMcpRole(reader, "read");
    assert.throws(() => assertMcpRole(reader, "write"), (err) => err instanceof HttpError && err.status === 403);
    assert.throws(() => assertMcpRole(reader, "admin"), (err) => err instanceof HttpError && err.status === 403);
  });

  it("enforces project allowlist scoping", () => {
    const globalToken = makeAuth({ projectIds: null });
    assert.equal(canAccessProject(globalToken, "proj-a"), true);
    assertProjectAccess(globalToken, "proj-b");

    const scoped = makeAuth({ projectIds: ["proj-a"] });
    assert.equal(canAccessProject(scoped, "proj-a"), true);
    assert.equal(canAccessProject(scoped, "proj-b"), false);
    assertProjectAccess(scoped, "proj-a");
    assert.throws(() => assertProjectAccess(scoped, "proj-b"), (err) => err instanceof HttpError && err.status === 403);
  });

  it("requires unrestricted admin role for project registration", () => {
    assertUnrestrictedAdmin(makeAuth({ role: "admin", projectIds: null }));
    assert.throws(
      () => assertUnrestrictedAdmin(makeAuth({ role: "write", projectIds: null })),
      (err) => err instanceof HttpError && err.status === 403,
    );
    assert.throws(
      () => assertUnrestrictedAdmin(makeAuth({ role: "admin", projectIds: ["proj-a"] })),
      (err) => err instanceof HttpError && err.status === 403,
    );
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type { McpTokenRow } from "../db/schema.js";
import type { DbScope, DbTx, SystemDb, TenantDb } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import {
  DbMcpTokenStore,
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

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const PROJ_A = "33333333-3333-4333-8333-333333333333";
const PROJ_B = "44444444-4444-4444-8444-444444444444";

function makeAuth(overrides: Partial<AuthenticatedMcpToken> = {}): AuthenticatedMcpToken {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    orgId: ORG_A,
    name: "test-token",
    tokenPrefix: "sdlc_mcp_12345678",
    role: "write",
    projectIds: null,
    expiresAt: null,
    ...overrides,
  };
}

function createFakeDbScope() {
  const tokenRows: McpTokenRow[] = [];
  const projectRows = [
    { id: PROJ_A, orgId: ORG_A },
    { id: PROJ_B, orgId: ORG_B },
  ];
  const scopeCalls: Array<{ kind: "org" | "system"; orgId?: string }> = [];

  const makeTx = (activeOrgId: string | null): DbTx => {
    const txObj = {
      select: (cols?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          const isProjects = cols && "id" in cols && Object.keys(cols).length === 1;
          void table;
          return {
            where: () => {
              if (isProjects) {
                return Promise.resolve(
                  projectRows
                    .filter((p) => (activeOrgId ? p.orgId === activeOrgId : true))
                    .map((p) => ({ id: p.id })),
                );
              }
              const scopedTokens = activeOrgId
                ? tokenRows.filter((t) => t.orgId === activeOrgId)
                : tokenRows;
              return {
                orderBy: async () => [...scopedTokens],
                limit: async () => scopedTokens.slice(0, 1),
              };
            },
          };
        },
      }),
      insert: () => ({
        values: (vals: {
          orgId: string;
          name: string;
          tokenPrefix: string;
          tokenHash: string;
          role: McpTokenRow["role"];
          projectIds: string[] | null;
          expiresAt: Date | null;
          createdAt: Date;
        }) => ({
          returning: async () => {
            const row: McpTokenRow = {
              id: randomUUID(),
              orgId: vals.orgId,
              name: vals.name,
              tokenPrefix: vals.tokenPrefix,
              tokenHash: vals.tokenHash,
              role: vals.role,
              projectIds: vals.projectIds,
              expiresAt: vals.expiresAt,
              lastUsedAt: null,
              revokedAt: null,
              createdAt: vals.createdAt,
            };
            tokenRows.push(row);
            return [row];
          },
        }),
      }),
      update: () => ({
        set: (patch: Partial<McpTokenRow>) => ({
          where: () => ({
            returning: async () => {
              const target = tokenRows.find((t) => (activeOrgId ? t.orgId === activeOrgId : true));
              if (!target) return [];
              Object.assign(target, patch);
              return [target];
            },
          }),
        }),
      }),
      delete: () => ({
        where: () => ({
          returning: async () => {
            const idx = tokenRows.findIndex((t) => (activeOrgId ? t.orgId === activeOrgId : true));
            if (idx === -1) return [];
            const [removed] = tokenRows.splice(idx, 1);
            return [{ id: removed!.id }];
          },
        }),
      }),
    };
    return txObj as unknown as DbTx;
  };

  const dbScope: DbScope = {
    forOrg(orgId: string): TenantDb {
      scopeCalls.push({ kind: "org", orgId });
      const tx = makeTx(orgId);
      return {
        orgId,
        query: async <T>(fn: (t: DbTx) => Promise<T>) => fn(tx),
        transaction: async <T>(fn: (t: DbTx) => Promise<T>) => fn(tx),
      };
    },
    system(): SystemDb {
      scopeCalls.push({ kind: "system" });
      const tx = makeTx(null);
      return {
        query: async <T>(fn: (t: DbTx) => Promise<T>) => fn(tx),
        transaction: async <T>(fn: (t: DbTx) => Promise<T>) => fn(tx),
      };
    },
  };

  return { dbScope, tokenRows, scopeCalls };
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

describe("DbMcpTokenStore org-scoping", () => {
  it("scopes list/create/revoke/delete via forOrg(orgId) and authenticates via system() returning orgId", async () => {
    const { dbScope, scopeCalls } = createFakeDbScope();
    const store = new DbMcpTokenStore(dbScope);

    // Rejects creating a token referencing another org's projectId
    await assert.rejects(
      () => store.createToken(ORG_A, { name: "cross-org", role: "write", projectIds: [PROJ_B] }),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    );

    const { token, rawToken } = await store.createToken(ORG_A, {
      name: "org-a-ci",
      role: "write",
      projectIds: [PROJ_A],
    });
    assert.equal(token.orgId, ORG_A);
    assert.deepEqual(token.projectIds, [PROJ_A]);

    assert.equal((await store.listTokens(ORG_A)).length, 1);
    assert.equal((await store.listTokens(ORG_B)).length, 0);

    const authed = await store.authenticate(rawToken);
    assert.ok(authed);
    assert.equal(authed.orgId, ORG_A);
    assert.equal(authed.name, "org-a-ci");

    // Org B cannot revoke or delete Org A's token
    await assert.rejects(
      () => store.revokeToken(ORG_B, token.id),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
    await assert.rejects(
      () => store.deleteToken(ORG_B, token.id),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );

    const revoked = await store.revokeToken(ORG_A, token.id);
    assert.ok(revoked.revokedAt);
    assert.equal(await store.authenticate(rawToken), null);

    const deleted = await store.deleteToken(ORG_A, token.id);
    assert.deepEqual(deleted, { ok: true });
    assert.equal((await store.listTokens(ORG_A)).length, 0);

    assert.ok(scopeCalls.some((c) => c.kind === "org" && c.orgId === ORG_A));
    assert.ok(scopeCalls.some((c) => c.kind === "system"));
  });
});

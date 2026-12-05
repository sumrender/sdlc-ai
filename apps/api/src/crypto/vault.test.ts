import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { HttpError } from "../errors.js";
import type { DbExecutor } from "../db/tenant.js";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";
const { EnvKekProvider } = await import("./secrets.js");
const { TenantVault } = await import("./vault.js");

const TEST_KEK = randomBytes(32).toString("hex");
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";

interface MockOrgRow {
  encryptedDek: string;
  dekVersion: number;
}

interface RecordedQuery {
  orgId: string | undefined;
  lockStrength: string | null;
  limit: number | null;
}

function extractFirstParamString(node: unknown): string | undefined {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return undefined;
  if ("value" in node && typeof (node as { value: unknown }).value === "string") {
    return (node as { value: string }).value;
  }
  if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      const found = extractFirstParamString(chunk);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function createMockDb(orgs: Map<string, MockOrgRow>): {
  executor: DbExecutor;
  queries: RecordedQuery[];
  advisoryLocks: number;
} {
  const queries: RecordedQuery[] = [];
  let advisoryLocks = 0;

  const executor = {
    async execute() {
      advisoryLocks += 1;
      return [];
    },
    select() {
      let targetOrgId: string | undefined;
      const lockStrength: string | null = null;
      let limitCount: number | null = null;

      const builder = {
        from() {
          return builder;
        },
        where(condition: unknown) {
          targetOrgId = extractFirstParamString(condition);
          return builder;
        },
        limit(count: number) {
          limitCount = count;
          return builder;
        },
        then<TResult1 = MockOrgRow[], TResult2 = never>(
          onfulfilled?: ((value: MockOrgRow[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): Promise<TResult1 | TResult2> {
          queries.push({ orgId: targetOrgId, lockStrength, limit: limitCount });
          const row = targetOrgId ? orgs.get(targetOrgId) : undefined;
          const rows = row ? [row] : [];
          return Promise.resolve(rows).then(onfulfilled, onrejected);
        },
      };

      return builder;
    },
  };

  return {
    executor: executor as unknown as DbExecutor,
    queries,
    get advisoryLocks() {
      return advisoryLocks;
    },
  };
}

describe("TenantVault", () => {
  it("validates configuration via KekProvider and generates wrapped v1 DEKs", async () => {
    const kek = new EnvKekProvider({ key: TEST_KEK });
    const vault = new TenantVault(kek);
    assert.doesNotThrow(() => vault.validateConfigured());

    const unconfiguredVault = new TenantVault(new EnvKekProvider({ allowFakeFallback: false }));
    assert.throws(() => unconfiguredVault.validateConfigured(), /SECRETS_ENCRYPTION_KEY is not configured/);

    const generated = await vault.generateWrappedDek();
    assert.equal(generated.dekVersion, 1);
    assert.ok(generated.encryptedDek.startsWith("kek_v1:"));
    assert.equal((await kek.unwrapDek(generated.encryptedDek)).length, 32);
  });

  it("encrypts with shared advisory lock and decrypts v1: payloads for org and project scopes", async () => {
    const kek = new EnvKekProvider({ key: TEST_KEK });
    const vault = new TenantVault(kek);
    const { encryptedDek, dekVersion } = await vault.generateWrappedDek();

    const orgs = new Map<string, MockOrgRow>([[ORG_A, { encryptedDek, dekVersion }]]);
    const dbMock = createMockDb(orgs);
    const { executor } = dbMock;

    const orgSecret = await vault.encryptSecret(ORG_A, "org", "OPENAI_API_KEY", "sk-org-12345678", executor);
    assert.ok(orgSecret.ciphertext.startsWith("v1:1:"));
    assert.equal(orgSecret.ciphertext.split(":").length, 5);
    assert.equal(orgSecret.hint, "••••5678");
    assert.equal(orgSecret.dekVersion, 1);
    assert.equal(dbMock.advisoryLocks, 1);

    const projSecret = await vault.encryptSecret(
      ORG_A,
      "project:proj-1",
      "GITHUB_TOKEN",
      "ghp_project_abcd",
      executor,
    );
    assert.ok(projSecret.ciphertext.startsWith("v1:1:"));
    assert.equal(dbMock.advisoryLocks, 2);

    assert.equal(
      await vault.decryptSecret(ORG_A, "org", "OPENAI_API_KEY", orgSecret.ciphertext, executor),
      "sk-org-12345678",
    );
    assert.equal(
      await vault.decryptSecret(ORG_A, "project:proj-1", "GITHUB_TOKEN", projSecret.ciphertext, executor),
      "ghp_project_abcd",
    );
  });

  it("rejects AAD mismatches across orgs, scopes, and secret names even with identical DEKs", async () => {
    const kek = new EnvKekProvider({ key: TEST_KEK });
    const vault = new TenantVault(kek);
    const sharedDek = randomBytes(32);
    const sharedWrapped = await kek.wrapDek(sharedDek);

    const orgs = new Map<string, MockOrgRow>([
      [ORG_A, { encryptedDek: sharedWrapped, dekVersion: 1 }],
      [ORG_B, { encryptedDek: sharedWrapped, dekVersion: 1 }],
    ]);
    const { executor } = createMockDb(orgs);

    const encrypted = await vault.encryptSecret(ORG_A, "project:p1", "GITHUB_TOKEN", "ghp_secret_value", executor);

    // Cross-org swap rejected
    await assert.rejects(() => vault.decryptSecret(ORG_B, "project:p1", "GITHUB_TOKEN", encrypted.ciphertext, executor));
    // Cross-scope swap rejected
    await assert.rejects(() => vault.decryptSecret(ORG_A, "org", "GITHUB_TOKEN", encrypted.ciphertext, executor));
    await assert.rejects(() => vault.decryptSecret(ORG_A, "project:p2", "GITHUB_TOKEN", encrypted.ciphertext, executor));
    // Cross-secret-name swap rejected
    await assert.rejects(() => vault.decryptSecret(ORG_A, "project:p1", "RENDER_API_KEY", encrypted.ciphertext, executor));

    // Malformed payloads rejected
    await assert.rejects(() => vault.decryptSecret(ORG_A, "project:p1", "GITHUB_TOKEN", "v0:1:a:b:c", executor), /Malformed/);
    await assert.rejects(() => vault.decryptSecret(ORG_A, "project:p1", "GITHUB_TOKEN", "v1:0:a:b:c", executor), /invalid DEK version/);
    await assert.rejects(() => vault.decryptSecret(ORG_A, "project:p1", "GITHUB_TOKEN", "v1:1abc:a:b:c", executor), /invalid DEK version/);
  });

  it("caches DEKs within TTL, bypasses cache on dekVersion mismatch, and respects invalidateOrg", async () => {
    const kek = new EnvKekProvider({ key: TEST_KEK });
    let nowMs = 1_000_000;
    const vault = new TenantVault(kek, { cacheTtlMs: 5_000, now: () => nowMs });

    const dekV1 = await vault.generateWrappedDek();
    const dekV2 = { encryptedDek: await kek.wrapDek(randomBytes(32)), dekVersion: 2 };
    const orgs = new Map<string, MockOrgRow>([[ORG_A, dekV1]]);
    const { executor, queries } = createMockDb(orgs);

    // First fetch hits DB and caches v1
    const first = await vault.getOrgDek(ORG_A, executor);
    assert.equal(first.dekVersion, 1);
    assert.equal(queries.length, 1);

    // Second fetch within TTL hits cache
    const second = await vault.getOrgDek(ORG_A, executor, 1);
    assert.equal(second.dekVersion, 1);
    assert.equal(queries.length, 1);

    // Simulate DEK rotation in DB to v2 and encrypt a v2 secret
    orgs.set(ORG_A, dekV2);
    const v2Secret = await vault.encryptSecret(ORG_A, "org", "TOKEN", "v2-secret-value", executor);
    assert.equal(v2Secret.dekVersion, 2);

    // Requesting expectedDekVersion=2 bypasses v1 cache and resolves v2
    const fetchedV2 = await vault.getOrgDek(ORG_A, executor, 2);
    assert.equal(fetchedV2.dekVersion, 2);
    const countBeforeHit = queries.length;
    assert.equal(
      await vault.decryptSecret(ORG_A, "org", "TOKEN", v2Secret.ciphertext, executor),
      "v2-secret-value",
    );
    assert.equal(queries.length, countBeforeHit);

    // Requesting stale expectedDekVersion=1 when cache holds v2 bypasses cache, queries DB, and throws mismatch
    await assert.rejects(() => vault.getOrgDek(ORG_A, executor, 1), /DEK version mismatch/);
    const countAfterMismatch = queries.length;
    assert.equal(countAfterMismatch, countBeforeHit + 1);

    // Explicit invalidateOrg clears cache
    vault.invalidateOrg(ORG_A);
    await vault.getOrgDek(ORG_A, executor);
    assert.equal(queries.length, countAfterMismatch + 1);

    // TTL expiry clears cache
    nowMs += 5_000;
    await vault.getOrgDek(ORG_A, executor);
    assert.equal(queries.length, countAfterMismatch + 2);
  });

  it("throws 404 when organization is missing and 500 when encryptedDek is empty", async () => {
    const kek = new EnvKekProvider({ key: TEST_KEK });
    const vault = new TenantVault(kek);
    const orgs = new Map<string, MockOrgRow>([[ORG_B, { encryptedDek: "", dekVersion: 1 }]]);
    const { executor } = createMockDb(orgs);

    await assert.rejects(
      () => vault.getOrgDek(ORG_A, executor),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
    await assert.rejects(
      () => vault.getOrgDek(ORG_B, executor),
      (err: unknown) => err instanceof HttpError && err.status === 500,
    );
  });
});

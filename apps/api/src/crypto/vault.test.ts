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

  it("re-wraps a DEK under the current KEK when it unwraps with the previous one, surviving a second rotation", async () => {
    const KEK_1 = randomBytes(32).toString("hex");
    const KEK_2 = randomBytes(32).toString("hex");
    const KEK_3 = randomBytes(32).toString("hex");

    // Org DEK and a secret created under the first KEK.
    const original = new TenantVault(new EnvKekProvider({ key: KEK_1 }));
    const { encryptedDek, dekVersion } = await original.generateWrappedDek();
    const orgs = new Map<string, MockOrgRow>([[ORG_A, { encryptedDek, dekVersion }]]);
    const { executor } = createMockDb(orgs);
    const secret = await original.encryptSecret(ORG_A, "org", "API_KEY", "value-under-kek-1", executor);

    // First rotation (KEK_1 -> KEK_2): the DEK still unwraps via previousKey and is re-wrapped + persisted.
    const persisted: Array<{ orgId: string; dekVersion: number }> = [];
    const afterFirstRotation = new TenantVault(new EnvKekProvider({ key: KEK_2, previousKey: KEK_1 }), {
      persistRewrappedDek: async (input) => {
        const row = orgs.get(input.orgId);
        if (!row || row.encryptedDek !== input.previousEncryptedDek || row.dekVersion !== input.dekVersion) {
          return false;
        }
        orgs.set(input.orgId, { encryptedDek: input.encryptedDek, dekVersion: row.dekVersion });
        persisted.push({ orgId: input.orgId, dekVersion: input.dekVersion });
        return true;
      },
    });
    assert.equal(
      await afterFirstRotation.decryptSecret(ORG_A, "org", "API_KEY", secret.ciphertext, executor),
      "value-under-kek-1",
    );
    await afterFirstRotation.whenRewrapsSettled();
    assert.deepEqual(persisted, [{ orgId: ORG_A, dekVersion }]);

    const stored = orgs.get(ORG_A);
    assert.ok(stored);
    assert.notEqual(stored.encryptedDek, encryptedDek);
    assert.equal(stored.dekVersion, dekVersion, "re-wrapping must not change the DEK version");
    // The stored DEK no longer depends on KEK_1 at all.
    const kek2Only = new EnvKekProvider({ key: KEK_2 });
    assert.deepEqual(await kek2Only.unwrapDekWithStatus(stored.encryptedDek), {
      dek: await new EnvKekProvider({ key: KEK_1 }).unwrapDek(encryptedDek),
      needsRewrap: false,
    });

    // Already-current DEKs are not re-wrapped again.
    const steady = new TenantVault(kek2Only, {
      persistRewrappedDek: async () => {
        throw new Error("must not be called for a DEK wrapped under the current KEK");
      },
    });
    await steady.getOrgDek(ORG_A, executor);
    await steady.whenRewrapsSettled();

    // Second rotation (KEK_2 -> KEK_3): KEK_1 is gone, yet the secret is still readable.
    const afterSecondRotation = new TenantVault(new EnvKekProvider({ key: KEK_3, previousKey: KEK_2 }));
    assert.equal(
      await afterSecondRotation.decryptSecret(ORG_A, "org", "API_KEY", secret.ciphertext, executor),
      "value-under-kek-1",
    );

    // Without the re-wrap, the same second rotation would have lost the DEK.
    const neverRewrapped = new Map<string, MockOrgRow>([[ORG_A, { encryptedDek, dekVersion }]]);
    const lost = new TenantVault(new EnvKekProvider({ key: KEK_3, previousKey: KEK_2 }));
    await assert.rejects(() => lost.getOrgDek(ORG_A, createMockDb(neverRewrapped).executor), /Could not unwrap DEK/);
  });

  it("never fails or blocks the caller when persisting a re-wrapped DEK fails", async () => {
    const KEK_1 = randomBytes(32).toString("hex");
    const KEK_2 = randomBytes(32).toString("hex");
    const { encryptedDek, dekVersion } = await new TenantVault(new EnvKekProvider({ key: KEK_1 })).generateWrappedDek();
    const orgs = new Map<string, MockOrgRow>([[ORG_A, { encryptedDek, dekVersion }]]);
    const { executor } = createMockDb(orgs);

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: unknown) => {
      warnings.push(String(msg));
    };
    try {
      const vault = new TenantVault(new EnvKekProvider({ key: KEK_2, previousKey: KEK_1 }), {
        persistRewrappedDek: async () => {
          throw new Error("db unavailable");
        },
      });
      const { dek } = await vault.getOrgDek(ORG_A, executor);
      assert.equal(dek.length, 32);
      await vault.whenRewrapsSettled();
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(orgs.get(ORG_A)?.encryptedDek, encryptedDek);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /could not re-wrap DEK/);
    assert.ok(!warnings[0]?.includes(encryptedDek));
  });
});

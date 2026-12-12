import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { closeDb, db, runMigrations } from "../db/index.js";
import { organizations } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EnvKekProvider } from "./secrets.js";
import { TenantVault, persistRewrappedDek } from "./vault.js";

describe("TenantVault DEK re-wrap against Postgres", () => {
  const dbScope = createDbScope(db);
  const createdOrgIds: string[] = [];

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    await dbScope.system().transaction(async (tx) => {
      for (const orgId of createdOrgIds) {
        await tx.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
      }
    });
    await closeDb();
  });

  async function seedOrg(encryptedDek: string, dekVersion: number): Promise<string> {
    const orgId = randomUUID();
    await dbScope.system().transaction((tx) =>
      tx.insert(organizations).values({
        id: orgId,
        slug: `rewrap-${orgId.slice(0, 8)}`,
        name: "Rewrap Org",
        encryptedDek,
        dekVersion,
      }),
    );
    createdOrgIds.push(orgId);
    return orgId;
  }

  const storedDek = async (orgId: string) => {
    const [row] = await dbScope
      .system()
      .query((tx) =>
        tx
          .select({ encryptedDek: organizations.encryptedDek, dekVersion: organizations.dekVersion })
          .from(organizations)
          .where(eq(organizations.id, orgId)),
      );
    assert.ok(row);
    return row;
  };

  it("lazily persists a re-wrapped DEK from a tenant-scoped read and keeps secrets readable after a second rotation", async () => {
    const KEK_1 = randomBytes(32).toString("hex");
    const KEK_2 = randomBytes(32).toString("hex");
    const KEK_3 = randomBytes(32).toString("hex");

    const v1 = new TenantVault(new EnvKekProvider({ key: KEK_1 }));
    const wrapped = await v1.generateWrappedDek();
    const orgId = await seedOrg(wrapped.encryptedDek, wrapped.dekVersion);
    const secret = await dbScope
      .forOrg(orgId)
      .transaction((tx) => v1.encryptSecret(orgId, "org", "API_KEY", "survives-two-rotations", tx));

    // Rotation 1. The read happens inside a tenant transaction (role `sdlc_app`, no UPDATE on
    // `organizations`); persistence runs on a separate system-scope transaction.
    const v2 = new TenantVault(new EnvKekProvider({ key: KEK_2, previousKey: KEK_1 }), {
      persistRewrappedDek: (input) => dbScope.system().transaction((tx) => persistRewrappedDek(tx, input)),
    });
    assert.equal(
      await dbScope.forOrg(orgId).query((tx) => v2.decryptSecret(orgId, "org", "API_KEY", secret.ciphertext, tx)),
      "survives-two-rotations",
    );
    await v2.whenRewrapsSettled();

    const afterFirst = await storedDek(orgId);
    assert.notEqual(afterFirst.encryptedDek, wrapped.encryptedDek);
    assert.equal(afterFirst.dekVersion, wrapped.dekVersion);

    // Rotation 2: KEK_1 is no longer available anywhere.
    const v3 = new TenantVault(new EnvKekProvider({ key: KEK_3, previousKey: KEK_2 }));
    assert.equal(
      await dbScope.forOrg(orgId).query((tx) => v3.decryptSecret(orgId, "org", "API_KEY", secret.ciphertext, tx)),
      "survives-two-rotations",
    );
  });

  it("rewrapStaleDeks sweeps organizations that were never read, and the swap is compare-and-set", async () => {
    const KEK_1 = randomBytes(32).toString("hex");
    const KEK_2 = randomBytes(32).toString("hex");

    const v1 = new TenantVault(new EnvKekProvider({ key: KEK_1 }));
    const stale = await v1.generateWrappedDek();
    const staleOrgId = await seedOrg(stale.encryptedDek, stale.dekVersion);

    const kek2 = new EnvKekProvider({ key: KEK_2, previousKey: KEK_1 });
    const v2 = new TenantVault(kek2);
    const current = await v2.generateWrappedDek();
    const currentOrgId = await seedOrg(current.encryptedDek, current.dekVersion);

    const result = await dbScope.system().transaction((tx) => v2.rewrapStaleDeks(tx));
    // Other organizations in the shared test database use a different KEK: they are reported as
    // failed and left untouched, never rewritten.
    assert.ok(result.scanned >= 2);
    assert.equal(result.rewrapped, 1);
    assert.ok(!result.failed.includes(staleOrgId));
    assert.ok(!result.failed.includes(currentOrgId));

    const staleAfter = await storedDek(staleOrgId);
    assert.notEqual(staleAfter.encryptedDek, stale.encryptedDek);
    // Same DEK bytes, now wrapped under KEK_2 only.
    assert.deepEqual(
      await new EnvKekProvider({ key: KEK_2 }).unwrapDek(staleAfter.encryptedDek),
      await new EnvKekProvider({ key: KEK_1 }).unwrapDek(stale.encryptedDek),
    );
    assert.equal((await storedDek(currentOrgId)).encryptedDek, current.encryptedDek);

    // A second sweep is a no-op.
    const again = await dbScope.system().transaction((tx) => v2.rewrapStaleDeks(tx));
    assert.equal(again.rewrapped, 0);

    // Compare-and-set: a stale `previousEncryptedDek` never overwrites the stored DEK.
    const swapped = await dbScope.system().transaction((tx) =>
      persistRewrappedDek(tx, {
        orgId: staleOrgId,
        dekVersion: stale.dekVersion,
        previousEncryptedDek: stale.encryptedDek,
        encryptedDek: "kek_v1:attacker:or:stale",
      }),
    );
    assert.equal(swapped, false);
    assert.equal((await storedDek(staleOrgId)).encryptedDek, staleAfter.encryptedDek);
  });
});

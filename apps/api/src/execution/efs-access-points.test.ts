import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CreateAccessPointCommand, DeleteAccessPointCommand } from "@aws-sdk/client-efs";
import type { DbScope, DbTx, SystemDb, TenantDb } from "../db/tenant.js";
import { SandboxError } from "../errors.js";
import { EfsAccessPointManager, type EfsClientLike } from "./efs-access-points.js";

const ORG_ID = "11111111-1111-4111-8111-111111111111";

function createFakeDbScope(initialAccessPointId: string | null, orgExists = true): {
  dbScope: DbScope;
  getPersisted: () => string | null;
} {
  let persisted = initialAccessPointId;

  const fakeTx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (orgExists ? [{ efsAccessPointId: persisted }] : []),
        }),
      }),
    }),
    update: () => ({
      set: (values: { efsAccessPointId?: string | null }) => ({
        where: async () => {
          if (values.efsAccessPointId !== undefined) {
            persisted = values.efsAccessPointId;
          }
          return [];
        },
      }),
    }),
  } as unknown as DbTx;

  const systemDb: SystemDb = {
    query: async <T>(fn: (tx: DbTx) => Promise<T>) => fn(fakeTx),
    transaction: async <T>(fn: (tx: DbTx) => Promise<T>) => fn(fakeTx),
  };

  const dbScope: DbScope = {
    forOrg(id: string): TenantDb {
      throw new Error(`Unexpected forOrg(${id}) call`);
    },
    system: () => systemDb,
  };

  return { dbScope, getPersisted: () => persisted };
}

describe("EfsAccessPointManager", () => {
  it("returns cached organizations.efsAccessPointId without calling EFS", async () => {
    const { dbScope } = createFakeDbScope("fsap-existing-123");
    let efsCalls = 0;
    const client: EfsClientLike = {
      async send<T>() {
        efsCalls += 1;
        return {} as T;
      },
    };

    const manager = new EfsAccessPointManager({
      fileSystemId: "fs-12345",
      region: "ap-south-1",
      dbScope,
      client,
    });

    const apId = await manager.ensureOrgAccessPoint(ORG_ID);
    assert.equal(apId, "fsap-existing-123");
    assert.equal(efsCalls, 0);
  });

  it("creates an org-scoped EFS access point and persists it on organizations", async () => {
    const { dbScope, getPersisted } = createFakeDbScope(null);
    const commands: Array<CreateAccessPointCommand> = [];

    const client: EfsClientLike = {
      async send<T>(command: object) {
        assert.ok(command instanceof CreateAccessPointCommand);
        commands.push(command);
        return { AccessPointId: "fsap-new-999" } as T;
      },
    };

    const manager = new EfsAccessPointManager({
      fileSystemId: "fs-abcde",
      region: "us-east-1",
      dbScope,
      client,
    });

    const apId = await manager.ensureOrgAccessPoint(ORG_ID);
    assert.equal(apId, "fsap-new-999");
    assert.equal(getPersisted(), "fsap-new-999");
    assert.equal(commands.length, 1);

    const input = commands[0]!.input;
    assert.equal(input.FileSystemId, "fs-abcde");
    assert.equal(input.ClientToken, ORG_ID);
    assert.deepEqual(input.PosixUser, { Uid: 1000, Gid: 1000 });
    assert.deepEqual(input.RootDirectory, {
      Path: `/orgs/${ORG_ID}`,
      CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: "0750" },
    });
    assert.deepEqual(input.Tags, [
      { Key: "sdlc:managed", Value: "true" },
      { Key: "sdlc:org-id", Value: ORG_ID },
    ]);
  });

  it("throws SandboxError for invalid orgId, missing org row, or missing AccessPointId", async () => {
    const { dbScope } = createFakeDbScope(null, false);
    const manager = new EfsAccessPointManager({
      fileSystemId: "fs-1",
      region: "us-east-1",
      dbScope,
      client: {
        async send<T>() {
          return {} as T;
        },
      },
    });

    await assert.rejects(() => manager.ensureOrgAccessPoint("not-a-uuid"), SandboxError);
    await assert.rejects(() => manager.ensureOrgAccessPoint(ORG_ID), /not found/);

    const emptyApScope = createFakeDbScope(null, true).dbScope;
    const emptyApManager = new EfsAccessPointManager({
      fileSystemId: "fs-1",
      region: "us-east-1",
      dbScope: emptyApScope,
      client: {
        async send<T>() {
          return {} as T;
        },
      },
    });
    await assert.rejects(() => emptyApManager.ensureOrgAccessPoint(ORG_ID), /no AccessPointId/);
  });

  it("deletes access points and ignores AccessPointNotFound", async () => {
    const { dbScope } = createFakeDbScope(null);
    const deletedIds: string[] = [];
    let mode: "ok" | "not_found" | "error" = "ok";

    const manager = new EfsAccessPointManager({
      fileSystemId: "fs-1",
      region: "us-east-1",
      dbScope,
      client: {
        async send<T>(command: object) {
          assert.ok(command instanceof DeleteAccessPointCommand);
          deletedIds.push(command.input.AccessPointId ?? "");
          if (mode === "not_found") {
            throw Object.assign(new Error("AccessPointNotFound"), { name: "AccessPointNotFound" });
          }
          if (mode === "error") {
            throw new Error("AccessDenied");
          }
          return {} as T;
        },
      },
    });

    await manager.deleteOrgAccessPoint("fsap-1");
    assert.deepEqual(deletedIds, ["fsap-1"]);

    mode = "not_found";
    await manager.deleteOrgAccessPoint("fsap-gone");

    mode = "error";
    await assert.rejects(() => manager.deleteOrgAccessPoint("fsap-err"), /AccessDenied/);
  });
});

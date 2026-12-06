import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { closeDb, db, runMigrations, type Db } from "./index.js";
import * as schema from "./schema.js";
import {
  artifacts,
  githubInstallations,
  mcpOAuthClients,
  mcpOAuthCodes,
  mcpOAuthGrants,
  mcpTokens,
  orgSecrets,
  organizations,
  projectSecrets,
  projects,
  sessions,
  tasks,
  users,
} from "./schema.js";
import { createDbScope, type DbScope } from "./tenant.js";

function extractPgCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && typeof current.code === "string") {
      return current.code;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

const sampleConfig = ProjectConfigV3Schema.parse({
  version: 3,
  components: [{ id: "app", name: "App" }],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
});
const sampleConfigHash = hashProjectConfig(sampleConfig);

describe("PostgreSQL RLS and composite FK multi-tenant isolation", () => {
  const testRunId = crypto.randomUUID().slice(0, 8);
  const simRole = `sdlc_rds_sim_${testRunId}`;
  const simPassword = crypto.randomBytes(16).toString("hex");

  let rdsSimClient: postgres.Sql;
  let rdsSimDb: Db;
  let scope: DbScope;

  let orgAId = "";
  let orgBId = "";
  let userAId = "";
  let userBId = "";
  let projAId = "";
  let projBId = "";
  let taskAId = "";
  let taskBId = "";
  let installationAId = "";

  before(async () => {
    await runMigrations();

    // Create a NOSUPERUSER NOBYPASSRLS role simulating AWS RDS master user semantics.
    await db.execute(
      sql.raw(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${simRole}') THEN
            CREATE ROLE "${simRole}" LOGIN PASSWORD '${simPassword}' NOSUPERUSER NOBYPASSRLS;
          END IF;
        END $$;
      `),
    );
    await db.execute(sql.raw(`GRANT sdlc_app TO "${simRole}"`));
    await db.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO "${simRole}"`));
    await db.execute(sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${simRole}"`));

    const simUrl = new URL(env.DATABASE_URL);
    simUrl.username = simRole;
    simUrl.password = simPassword;
    rdsSimClient = postgres(simUrl.toString(), {
      max: 5,
      idle_timeout: 10,
      connect_timeout: 15,
      onnotice: () => undefined,
    });
    rdsSimDb = drizzle(rdsSimClient, { schema });
    scope = createDbScope(rdsSimDb);

    // Seed two isolated organizations and tenant rows under system().
    await scope.system().transaction(async (tx) => {
      const [uA] = await tx
        .insert(users)
        .values({
          githubId: `gh-a-${testRunId}`,
          githubLogin: `user-a-${testRunId}`,
          name: "User A",
        })
        .returning();
      const [uB] = await tx
        .insert(users)
        .values({
          githubId: `gh-b-${testRunId}`,
          githubLogin: `user-b-${testRunId}`,
          name: "User B",
        })
        .returning();
      assert.ok(uA && uB);
      userAId = uA.id;
      userBId = uB.id;

      const [oA] = await tx
        .insert(organizations)
        .values({
          slug: `org-a-${testRunId}`,
          name: "Org A",
          encryptedDek: "v1:fake-dek-a",
        })
        .returning();
      const [oB] = await tx
        .insert(organizations)
        .values({
          slug: `org-b-${testRunId}`,
          name: "Org B",
          encryptedDek: "v1:fake-dek-b",
        })
        .returning();
      assert.ok(oA && oB);
      orgAId = oA.id;
      orgBId = oB.id;

      await tx.insert(sessions).values({
        userId: userAId,
        tokenHash: `sess-hash-${testRunId}`,
        activeOrgId: orgAId,
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const [instA] = await tx
        .insert(githubInstallations)
        .values({
          orgId: orgAId,
          installationId: `inst-${testRunId}`,
          accountLogin: `acct-${testRunId}`,
          accountType: "Organization",
          installedByUserId: userAId,
        })
        .returning();
      assert.ok(instA);
      installationAId = instA.id;

      const [pA] = await tx
        .insert(projects)
        .values({
          orgId: orgAId,
          slug: `proj-a-${testRunId}`,
          previewSlug: `preview-a-${testRunId}`,
          name: "Project A",
          owner: "org-a",
          repo: "repo-a",
          githubInstallationId: installationAId,
          config: sampleConfig,
          configHash: sampleConfigHash,
        })
        .returning();
      const [pB] = await tx
        .insert(projects)
        .values({
          orgId: orgBId,
          slug: `proj-b-${testRunId}`,
          previewSlug: `preview-b-${testRunId}`,
          name: "Project B",
          owner: "org-b",
          repo: "repo-b",
          config: sampleConfig,
          configHash: sampleConfigHash,
        })
        .returning();
      assert.ok(pA && pB);
      projAId = pA.id;
      projBId = pB.id;

      await tx.insert(projectSecrets).values([
        {
          orgId: orgAId,
          projectId: projAId,
          name: "API_KEY",
          ciphertext: "cipher-a",
          hint: "...a",
        },
        {
          orgId: orgBId,
          projectId: projBId,
          name: "API_KEY",
          ciphertext: "cipher-b",
          hint: "...b",
        },
      ]);

      await tx.insert(orgSecrets).values([
        {
          orgId: orgAId,
          name: "ORG_TOKEN",
          ciphertext: "org-cipher-a",
          hint: "...oa",
        },
        {
          orgId: orgBId,
          name: "ORG_TOKEN",
          ciphertext: "org-cipher-b",
          hint: "...ob",
        },
      ]);

      const [tA] = await tx
        .insert(tasks)
        .values({
          orgId: orgAId,
          projectId: projAId,
          title: "Task A",
        })
        .returning();
      const [tB] = await tx
        .insert(tasks)
        .values({
          orgId: orgBId,
          projectId: projBId,
          title: "Task B",
        })
        .returning();
      assert.ok(tA && tB);
      taskAId = tA.id;
      taskBId = tB.id;

      await tx.insert(artifacts).values([
        {
          orgId: orgAId,
          taskId: taskAId,
          stageId: "planning",
          type: "LOG",
          name: "log-a.txt",
          storageKey: `${orgAId}/a.txt`,
        },
        {
          orgId: orgBId,
          taskId: taskBId,
          stageId: "planning",
          type: "LOG",
          name: "log-b.txt",
          storageKey: `${orgBId}/b.txt`,
        },
      ]);

      await tx.insert(mcpTokens).values([
        {
          orgId: orgAId,
          name: "token-a",
          tokenPrefix: "sdlc_mcp_aaaa",
          tokenHash: `hash-a-${testRunId}`,
        },
        {
          orgId: orgBId,
          name: "token-b",
          tokenPrefix: "sdlc_mcp_bbbb",
          tokenHash: `hash-b-${testRunId}`,
        },
      ]);

      await tx.insert(mcpOAuthClients).values({
        clientId: `client-${testRunId}`,
        clientName: "Tenant Test Client",
        redirectUris: ["http://127.0.0.1:41111/cb"],
      });

      await tx.insert(mcpOAuthCodes).values([
        {
          codeHash: `code-a-${testRunId}`,
          clientId: `client-${testRunId}`,
          userId: userAId,
          orgId: orgAId,
          redirectUri: "http://127.0.0.1:41111/cb",
          codeChallenge: "challenge-a",
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          codeHash: `code-b-${testRunId}`,
          clientId: `client-${testRunId}`,
          userId: userBId,
          orgId: orgBId,
          redirectUri: "http://127.0.0.1:41111/cb",
          codeChallenge: "challenge-b",
          expiresAt: new Date(Date.now() + 60_000),
        },
      ]);

      await tx.insert(mcpOAuthGrants).values([
        {
          orgId: orgAId,
          userId: userAId,
          clientId: `client-${testRunId}`,
          clientName: "Tenant Test Client",
          accessTokenHash: `oa-a-${testRunId}`,
          accessTokenExpiresAt: new Date(Date.now() + 60_000),
          refreshTokenHash: `or-a-${testRunId}`,
          refreshTokenExpiresAt: new Date(Date.now() + 3600_000),
        },
        {
          orgId: orgBId,
          userId: userBId,
          clientId: `client-${testRunId}`,
          clientName: "Tenant Test Client",
          accessTokenHash: `oa-b-${testRunId}`,
          accessTokenExpiresAt: new Date(Date.now() + 60_000),
          refreshTokenHash: `or-b-${testRunId}`,
          refreshTokenExpiresAt: new Date(Date.now() + 3600_000),
        },
      ]);
    });
  });

  after(async () => {
    try {
      await scope.system().transaction(async (tx) => {
        await tx.delete(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, `client-${testRunId}`));
        if (orgAId) await tx.delete(organizations).where(eq(organizations.id, orgAId));
        if (orgBId) await tx.delete(organizations).where(eq(organizations.id, orgBId));
        if (userAId) await tx.delete(users).where(eq(users.id, userAId));
        if (userBId) await tx.delete(users).where(eq(users.id, userBId));
      });
    } finally {
      await rdsSimClient.end({ timeout: 5 }).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE USAGE ON SCHEMA public FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE sdlc_app FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`DROP ROLE IF EXISTS "${simRole}"`)).catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  });

  it("rejects non-UUID organization IDs with 400 HttpError", () => {
    assert.throws(
      () => scope.forOrg("not-a-uuid"),
      (err) => err instanceof HttpError && err.status === 400 && err.message === "Invalid organization ID",
    );
  });

  it("scopes SELECTs across tenant tables to orgA without any WHERE clause", async () => {
    await scope.forOrg(orgAId).query(async (tx) => {
      const orgRows = await tx.select().from(organizations);
      assert.deepEqual(
        orgRows.map((r) => r.id),
        [orgAId],
      );

      const projRows = await tx.select().from(projects);
      assert.deepEqual(
        projRows.map((r) => r.id),
        [projAId],
      );

      const taskRows = await tx.select().from(tasks);
      assert.deepEqual(
        taskRows.map((r) => r.id),
        [taskAId],
      );

      const projSecretRows = await tx.select().from(projectSecrets);
      assert.equal(projSecretRows.length, 1);
      assert.equal(projSecretRows[0]?.orgId, orgAId);

      const orgSecretRows = await tx.select().from(orgSecrets);
      assert.equal(orgSecretRows.length, 1);
      assert.equal(orgSecretRows[0]?.orgId, orgAId);

      const artifactRows = await tx.select().from(artifacts);
      assert.equal(artifactRows.length, 1);
      assert.equal(artifactRows[0]?.orgId, orgAId);

      const mcpRows = await tx.select().from(mcpTokens);
      assert.equal(mcpRows.length, 1);
      assert.equal(mcpRows[0]?.orgId, orgAId);

      const oauthCodeRows = await tx.select().from(mcpOAuthCodes);
      assert.equal(oauthCodeRows.length, 1);
      assert.equal(oauthCodeRows[0]?.orgId, orgAId);

      const oauthGrantRows = await tx.select().from(mcpOAuthGrants);
      assert.equal(oauthGrantRows.length, 1);
      assert.equal(oauthGrantRows[0]?.orgId, orgAId);
    });
  });

  it("blocks cross-org INSERT under forOrg(orgA) with PG error 42501", async () => {
    await assert.rejects(
      () =>
        scope.forOrg(orgAId).transaction(async (tx) => {
          await tx.insert(projects).values({
            orgId: orgBId,
            slug: `cross-org-${testRunId}`,
            previewSlug: `cross-preview-${testRunId}`,
            name: "Cross Org",
            owner: "evil",
            repo: "evil",
            config: sampleConfig,
            configHash: sampleConfigHash,
          });
        }),
      (err) => extractPgCode(err) === "42501",
    );
  });

  it("blocks cross-org composite FK even under system() with PG error 23503", async () => {
    await assert.rejects(
      () =>
        scope.system().transaction(async (tx) => {
          await tx.insert(tasks).values({
            orgId: orgBId,
            projectId: projAId,
            title: "Cross-org FK task",
          });
        }),
      (err) => extractPgCode(err) === "23503",
    );
  });

  it("denies all access to sessions under forOrg(orgA) with PG error 42501", async () => {
    await assert.rejects(
      () =>
        scope.forOrg(orgAId).query(async (tx) => {
          await tx.select().from(sessions);
        }),
      (err) => extractPgCode(err) === "42501",
    );
  });

  it("nulls projects.github_installation_id on installation delete without touching org_id NOT NULL", async () => {
    await scope.forOrg(orgAId).transaction(async (tx) => {
      await tx.delete(githubInstallations).where(eq(githubInstallations.id, installationAId));
    });

    await scope.forOrg(orgAId).query(async (tx) => {
      const [proj] = await tx.select().from(projects).where(eq(projects.id, projAId));
      assert.ok(proj);
      assert.equal(proj.orgId, orgAId);
      assert.equal(proj.githubInstallationId, null);
    });
  });

  it("returns 0 rows when querying as NOSUPERUSER without app.current_org_id or app.rls_bypass", async () => {
    const orgRows = await rdsSimDb.select().from(organizations);
    const projRows = await rdsSimDb.select().from(projects);
    const taskRows = await rdsSimDb.select().from(tasks);
    assert.equal(orgRows.length, 0);
    assert.equal(projRows.length, 0);
    assert.equal(taskRows.length, 0);
  });
});

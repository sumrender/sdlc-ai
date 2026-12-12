import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { createDeps } from "../pipeline/deps.js";
import { createProjectRecord, updateProjectRecord } from "../pipeline/projects-service.js";
import { transitionStageInTx, updateTask } from "../pipeline/tasks.js";
import { MIGRATION_ADVISORY_LOCK_ID, closeDb, db, runMigrations, type Db } from "./index.js";
import {
  MAX_REPOS_PER_PROJECT,
  PROJECT_REPO_LIMIT_ERROR_CODE,
  assertWithinRepoLimit,
  buildProjectRepos,
  insertProjectRepo,
  legacyPrimaryRepo,
  loadProjectRepos,
  reconcileRepoRows,
  repoKeyFromName,
  syncProjectPrimaryRepo,
  syncTaskPrimaryRepo,
  toRepoSnapshot,
} from "./repos.js";
import * as schema from "./schema.js";
import { githubInstallations, organizations, projectRepos, projects, taskRepos, tasks, users } from "./schema.js";
import { createDbScope, type DbScope } from "./tenant.js";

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

function extractPgCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && typeof current.code === "string") return current.code;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/**
 * `runMigrations()` (called by every DB test file's `before`) reconciles repo rows for ALL projects, so
 * a parallel test process could fill in rows between this file's steps. Holding the migration advisory
 * lock makes those boot-time reconciles wait, which keeps the "no rows yet" assertions deterministic.
 */
async function withMigrationLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockClient = postgres(env.DATABASE_URL, {
    max: 1,
    idle_timeout: 20,
    connect_timeout: 30,
    onnotice: () => undefined,
  });
  try {
    await lockClient`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID})`;
    return await fn();
  } finally {
    await lockClient`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID})`.catch(() => undefined);
    await lockClient.end({ timeout: 5 }).catch(() => undefined);
  }
}

describe("repoKeyFromName / buildProjectRepos (pure)", () => {
  it("slugifies repo names and falls back to 'primary'", () => {
    assert.equal(repoKeyFromName("Acme_Web.App"), "acme-web-app");
    assert.equal(repoKeyFromName("---"), "primary");
  });

  it("synthesizes a primary from legacy columns and lets them override stale primary rows", () => {
    const legacy = { owner: "acme", repo: "web", defaultBranch: "trunk", githubInstallationId: null };
    const synthesized = buildProjectRepos(legacy, []);
    assert.equal(synthesized.length, 1);
    assert.deepEqual(synthesized[0], legacyPrimaryRepo(legacy));
    assert.equal(synthesized[0]!.isPrimary, true);

    const [overridden] = buildProjectRepos(legacy, [
      {
        id: crypto.randomUUID(),
        key: "web",
        owner: "old-owner",
        repo: "old-repo",
        defaultBranch: "main",
        githubInstallationId: null,
        isPrimary: true,
        position: 0,
      },
    ]);
    assert.equal(overridden!.owner, "acme");
    assert.equal(overridden!.repo, "web");
    assert.equal(overridden!.defaultBranch, "trunk");
    assert.equal(overridden!.key, "web");
    assert.ok(overridden!.id);
  });

  it("builds a Task repo snapshot of key, owner, repo and defaultBranch only", () => {
    const snapshot = toRepoSnapshot([
      {
        ...legacyPrimaryRepo({
          owner: "a",
          repo: "b",
          defaultBranch: "main",
          githubInstallationId: crypto.randomUUID(),
        }),
      },
    ]);
    assert.deepEqual(snapshot, [{ key: "b", owner: "a", repo: "b", defaultBranch: "main" }]);
  });

  it("enforces the one-repo cap constant", () => {
    assert.equal(MAX_REPOS_PER_PROJECT, 1);
    assert.doesNotThrow(() => assertWithinRepoLimit(0));
    assert.throws(
      () => assertWithinRepoLimit(1),
      (err) => err instanceof HttpError && err.status === 409 && err.code === PROJECT_REPO_LIMIT_ERROR_CODE,
    );
  });
});

describe("project_repos / task_repos schema, backfill, reconcile and dual-write", () => {
  const testRunId = crypto.randomUUID().slice(0, 8);
  const simRole = `sdlc_repos_sim_${testRunId}`;
  const simPassword = crypto.randomBytes(16).toString("hex");

  let rdsSimClient: postgres.Sql;
  let rdsSimDb: Db;
  let scope: DbScope;
  let orgId = "";
  let orgSlug = "";
  let userId = "";
  let installationId = "";
  const projectIds: string[] = [];

  async function makeProject(label: string, opts: { installation?: boolean; repo?: string } = {}) {
    return scope.system().transaction(async (tx) => {
      const [p] = await tx
        .insert(projects)
        .values({
          orgId,
          slug: `${label}-${testRunId}`,
          previewSlug: `${label}-prev-${testRunId}`,
          name: label,
          owner: "acme",
          repo: opts.repo ?? `repo-${label}`,
          defaultBranch: "main",
          githubInstallationId: opts.installation ? installationId : null,
          config: sampleConfig,
          configHash: sampleConfigHash,
        })
        .returning();
      projectIds.push(p!.id);
      return p!;
    });
  }

  before(async () => {
    await runMigrations();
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

    await scope.system().transaction(async (tx) => {
      const [u] = await tx
        .insert(users)
        .values({ githubId: `gh-repos-${testRunId}`, githubLogin: `repos-${testRunId}`, name: "Repos Test" })
        .returning();
      userId = u!.id;
      orgSlug = `org-repos-${testRunId}`;
      const [o] = await tx
        .insert(organizations)
        .values({ slug: orgSlug, name: "Repos Org", encryptedDek: "v1:fake-dek-repos" })
        .returning();
      orgId = o!.id;
      const [inst] = await tx
        .insert(githubInstallations)
        .values({
          orgId,
          installationId: `inst-repos-${testRunId}`,
          accountLogin: `acct-repos-${testRunId}`,
          accountType: "Organization",
          installedByUserId: userId,
        })
        .returning();
      installationId = inst!.id;
    });
  });

  after(async () => {
    try {
      await scope.system().transaction(async (tx) => {
        if (orgId) await tx.delete(organizations).where(eq(organizations.id, orgId));
        if (userId) await tx.delete(users).where(eq(users.id, userId));
      });
    } finally {
      await rdsSimClient.end({ timeout: 5 }).catch(() => undefined);
      await db
        .execute(sql.raw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${simRole}"`))
        .catch(() => undefined);
      await db.execute(sql.raw(`REVOKE USAGE ON SCHEMA public FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE sdlc_app FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`DROP ROLE IF EXISTS "${simRole}"`)).catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  });

  it("creates both tables with FORCE RLS, the tenant policy, grants, and org-composite keys", async () => {
    const rls = await db.execute<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(sql`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('project_repos', 'task_repos') ORDER BY relname
    `);
    assert.deepEqual(
      [...rls].map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity]),
      [
        ["project_repos", true, true],
        ["task_repos", true, true],
      ],
    );

    const policies = await db.execute<{ tablename: string; policyname: string; qual: string; with_check: string }>(sql`
      SELECT tablename, policyname, qual, with_check FROM pg_policies
      WHERE tablename IN ('project_repos', 'task_repos') ORDER BY tablename
    `);
    assert.equal(policies.length, 2);
    for (const policy of policies) {
      assert.equal(policy.policyname, "tenant_isolation");
      for (const expr of [policy.qual, policy.with_check]) {
        assert.match(expr, /app\.current_org_id/);
        assert.match(expr, /app\.rls_bypass/);
        assert.match(expr, /sdlc_app/);
      }
    }

    const grants = await db.execute<{ t: string; priv: string; ok: boolean }>(sql`
      SELECT t, priv, has_table_privilege('sdlc_app', t, priv) AS ok
      FROM unnest(ARRAY['project_repos', 'task_repos']) AS t,
           unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS priv
    `);
    assert.equal(grants.length, 8);
    assert.ok([...grants].every((g) => g.ok));

    const indexes = await db.execute<{ indexname: string }>(sql`
      SELECT indexname FROM pg_indexes WHERE tablename IN ('project_repos', 'task_repos')
    `);
    const names = new Set([...indexes].map((i) => i.indexname));
    for (const expected of ["project_repos_org_id_key", "task_repos_org_id_key", "project_repos_project_primary_key"]) {
      assert.ok(names.has(expected), `missing index ${expected}`);
    }

    // Composite org FKs, and the PG16 column-list SET NULL for the installation reference.
    const fks = await db.execute<{ conname: string; confdeltype: string; setcols: string[] | null }>(sql`
      SELECT c.conname, c.confdeltype,
             (SELECT array_agg(a.attname) FROM unnest(c.confdelsetcols) AS k
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k) AS setcols
      FROM pg_constraint c
      WHERE c.contype = 'f' AND c.conrelid IN ('project_repos'::regclass, 'task_repos'::regclass)
    `);
    const byName = new Map([...fks].map((f) => [f.conname, f]));
    const installationFk = byName.get("project_repos_org_installation_fk");
    assert.ok(installationFk);
    assert.equal(installationFk.confdeltype, "n");
    assert.deepEqual(installationFk.setcols, ["github_installation_id"]);
    for (const name of ["project_repos_org_project_fk", "task_repos_org_task_fk", "task_repos_org_project_repo_fk"]) {
      assert.ok(byName.has(name), `missing FK ${name}`);
    }
  });

  it("adds a nullable repo_snapshot column on tasks", async () => {
    const [col] = await db.execute<{ is_nullable: string; data_type: string }>(sql`
      SELECT is_nullable, data_type FROM information_schema.columns
      WHERE table_name = 'tasks' AND column_name = 'repo_snapshot'
    `);
    assert.equal(col?.is_nullable, "YES");
    assert.equal(col?.data_type, "jsonb");
  });

  it("backfills one primary repo per project and one task_repos row per branch/PR Task under FORCE RLS with a non-bypass role", async () => {
    await withMigrationLock(async () => {
      const project = await makeProject("backfill", { installation: true, repo: "Back_Fill.Repo" });
      const [withPr, withBranch, bare] = await scope.system().transaction(async (tx) =>
        tx
          .insert(tasks)
          .values([
            {
              orgId,
              projectId: project.id,
              title: "with pr",
              branchName: "task/pr",
              pullRequestNumber: 41,
              pullRequestUrl: "https://github.com/acme/x/pull/41",
              mergedCommitSha: "abc123",
            },
            { orgId, projectId: project.id, title: "with branch", branchName: "task/branch" },
            { orgId, projectId: project.id, title: "bare" },
          ])
          .returning(),
      );

      // Simulate a pre-migration database: no new-table rows exist yet.
      await scope.system().transaction(async (tx) => {
        await tx.delete(taskRepos).where(eq(taskRepos.orgId, orgId));
        await tx.delete(projectRepos).where(eq(projectRepos.orgId, orgId));
      });

      const migrationSql = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle/0006_project_repos.sql"),
        "utf8",
      );
      const backfill = migrationSql
        .slice(migrationSql.indexOf("-- Backfill."))
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const bypassOn = backfill.findIndex((s) => /set_config\('app\.rls_bypass', 'on', true\)/.test(s));
      assert.ok(bypassOn >= 0, "migration backfill must set app.rls_bypass locally");
      assert.match(backfill[backfill.length - 1]!, /set_config\('app\.rls_bypass', 'off', true\)/);

      // Without the bypass GUC the same statements see zero rows (the reason the migration sets it).
      await rdsSimDb.transaction(async (tx) => {
        for (const [i, stmt] of backfill.entries()) {
          if (i === bypassOn || i === backfill.length - 1) continue;
          await tx.execute(sql.raw(stmt.replace(/^-- .*$/gm, "")));
        }
      });
      const noBypassRows = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.orgId, orgId)));
      assert.equal(noBypassRows.length, 0);

      await rdsSimDb.transaction(async (tx) => {
        for (const stmt of backfill) {
          await tx.execute(sql.raw(stmt.replace(/^-- .*$/gm, "")));
        }
      });

      const repoRows = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)));
      assert.equal(repoRows.length, 1);
      const primary = repoRows[0]!;
      assert.equal(primary.isPrimary, true);
      assert.equal(primary.key, "back-fill-repo");
      assert.equal(primary.key, repoKeyFromName(project.repo));
      assert.equal(primary.owner, "acme");
      assert.equal(primary.repo, "Back_Fill.Repo");
      assert.equal(primary.githubInstallationId, installationId);
      assert.equal(primary.position, 0);
      assert.equal(primary.removedAt, null);

      const taskRows = await scope
        .system()
        .query((tx) => tx.select().from(taskRepos).where(eq(taskRepos.orgId, orgId)));
      const byTask = new Map(taskRows.map((r) => [r.taskId, r]));
      assert.equal(byTask.size, 2);
      assert.equal(byTask.has(bare!.id), false);
      const prRow = byTask.get(withPr!.id)!;
      assert.equal(prRow.projectRepoId, primary.id);
      assert.equal(prRow.branchName, "task/pr");
      assert.equal(prRow.pullRequestNumber, 41);
      assert.equal(prRow.pullRequestUrl, "https://github.com/acme/x/pull/41");
      assert.equal(prRow.mergedCommitSha, "abc123");
      assert.equal(prRow.headSha, null);
      assert.equal(prRow.baseSha, null);
      assert.equal(byTask.get(withBranch!.id)!.branchName, "task/branch");
    });
  });

  it("reconcile fills missing rows, repairs drift, and is idempotent (run as a non-bypass role)", async () => {
    await withMigrationLock(async () => {
      const project = await makeProject("reconcile");
      const [task] = await scope
        .system()
        .transaction(async (tx) =>
          tx
            .insert(tasks)
            .values({ orgId, projectId: project.id, title: "old-writer", branchName: "task/old", pullRequestNumber: 7 })
            .returning(),
        );
      const before = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)));
      assert.equal(before.length, 0, "rows written by an older API instance have no project_repos row");

      const first = await reconcileRepoRows(rdsSimDb);
      assert.ok(first.projectReposInserted >= 1);
      assert.ok(first.taskReposInserted >= 1);

      const [repoRow] = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)));
      assert.equal(repoRow?.isPrimary, true);
      assert.equal(repoRow?.repo, project.repo);
      const [taskRow] = await scope
        .system()
        .query((tx) => tx.select().from(taskRepos).where(eq(taskRepos.taskId, task!.id)));
      assert.equal(taskRow?.branchName, "task/old");
      assert.equal(taskRow?.pullRequestNumber, 7);

      // An older instance changes the legacy columns after the rows exist: reconcile re-aligns them.
      await scope.system().transaction(async (tx) => {
        await tx.update(tasks).set({ mergedCommitSha: "deadbeef", pullRequestNumber: 8 }).where(eq(tasks.id, task!.id));
        await tx.update(projects).set({ defaultBranch: "trunk" }).where(eq(projects.id, project.id));
      });
      const second = await reconcileRepoRows(rdsSimDb);
      assert.ok(second.taskReposUpdated >= 1);
      assert.ok(second.projectReposUpdated >= 1);
      const [fixedTask] = await scope
        .system()
        .query((tx) => tx.select().from(taskRepos).where(eq(taskRepos.taskId, task!.id)));
      assert.equal(fixedTask?.mergedCommitSha, "deadbeef");
      assert.equal(fixedTask?.pullRequestNumber, 8);
      const [fixedRepo] = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)));
      assert.equal(fixedRepo?.defaultBranch, "trunk");

      // Idempotent: a further run leaves this project's rows untouched (other processes may be writing
      // unrelated rows concurrently, so the global counters are not asserted).
      const snapshotRows = () =>
        scope.system().query(async (tx) => ({
          repos: await tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)),
          taskRows: await tx.select().from(taskRepos).where(eq(taskRepos.taskId, task!.id)),
        }));
      const beforeThird = await snapshotRows();
      await reconcileRepoRows(rdsSimDb);
      await reconcileRepoRows(rdsSimDb);
      assert.deepEqual(await snapshotRows(), beforeThird);
    });
  });

  it("caps a project at one non-removed repo and does not count soft-removed repos", async () => {
    const project = await makeProject("cap");
    await scope.forOrg(orgId).transaction(async (tx) => {
      const primary = await syncProjectPrimaryRepo(tx, project);
      assert.equal(primary.isPrimary, true);

      await assert.rejects(
        () =>
          insertProjectRepo(tx, {
            orgId,
            projectId: project.id,
            key: "second",
            owner: "acme",
            repo: "second",
            defaultBranch: "main",
            githubInstallationId: null,
            isPrimary: false,
            position: 1,
          }),
        (err) => err instanceof HttpError && err.status === 409 && err.code === PROJECT_REPO_LIMIT_ERROR_CODE,
      );
    });

    // A transaction that failed on the guard must not have inserted anything.
    const rows = await scope
      .system()
      .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, project.id)));
    assert.equal(rows.length, 1);

    // Soft-removed repos do not count toward the cap.
    await scope.system().transaction(async (tx) => {
      await tx.update(projectRepos).set({ removedAt: new Date() }).where(eq(projectRepos.projectId, project.id));
    });
    await scope.forOrg(orgId).transaction(async (tx) => {
      const added = await insertProjectRepo(tx, {
        orgId,
        projectId: project.id,
        key: "replacement",
        owner: "acme",
        repo: "replacement",
        defaultBranch: "main",
        githubInstallationId: null,
        isPrimary: true,
        position: 0,
      });
      assert.equal(added.isPrimary, true);
    });
  });

  it("dual-writes project_repos from createProjectRecord / updateProjectRecord and loads them as repos", async () => {
    const deps = createDeps({ db: rdsSimDb, dbScope: scope });
    const slug = `svc-${testRunId}`;
    const created = await createProjectRecord(deps, orgId, orgSlug, {
      slug,
      name: "Service project",
      repository: { owner: "acme", repo: "Svc.Repo", defaultBranch: "main" },
      githubInstallationId: installationId,
      config: sampleConfig,
      secrets: {},
      maxConcurrentTasks: 3,
    });
    projectIds.push(created.id);

    const repos = await scope.forOrg(orgId).query((tx) => loadProjectRepos(tx, created));
    assert.equal(repos.length, 1);
    assert.equal(repos[0]!.key, "svc-repo");
    assert.equal(repos[0]!.githubInstallationId, installationId);
    assert.ok(repos[0]!.id);

    await updateProjectRecord(deps, orgId, created.id, {
      repository: { owner: "acme-renamed", repo: "Svc.Repo2", defaultBranch: "develop" },
      githubInstallationId: null,
    });
    const [row] = await scope
      .system()
      .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, created.id)));
    assert.equal(row?.owner, "acme-renamed");
    assert.equal(row?.repo, "Svc.Repo2");
    assert.equal(row?.defaultBranch, "develop");
    assert.equal(row?.githubInstallationId, null);
    assert.equal(row?.key, "svc-repo", "the key is stable across a repository rename so config references survive");
    const count = await scope
      .system()
      .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, created.id)));
    assert.equal(count.length, 1);
  });

  it("dual-writes branch, PR and merged SHA from updateTask and transitionStageInTx onto the primary task_repos row", async () => {
    const project = await makeProject("dualwrite");
    await scope.forOrg(orgId).transaction((tx) => syncProjectPrimaryRepo(tx, project));
    const [task] = await scope
      .system()
      .transaction(async (tx) => tx.insert(tasks).values({ orgId, projectId: project.id, title: "dual" }).returning());
    const readRow = async () =>
      (await scope.system().query((tx) => tx.select().from(taskRepos).where(eq(taskRepos.taskId, task!.id))))[0];

    assert.equal(await readRow(), undefined, "no row until the Task has a branch, PR or merged SHA");

    await scope.forOrg(orgId).transaction((tx) => updateTask(task!.id, { title: "renamed" }, tx));
    assert.equal(await readRow(), undefined, "unrelated updates do not create rows");

    await scope.forOrg(orgId).transaction((tx) => updateTask(task!.id, { branchName: "task/dual" }, tx));
    assert.equal((await readRow())?.branchName, "task/dual");

    await scope
      .forOrg(orgId)
      .transaction((tx) =>
        updateTask(task!.id, { pullRequestNumber: 12, pullRequestUrl: "https://github.com/acme/x/pull/12" }, tx),
      );
    let row = await readRow();
    assert.equal(row?.branchName, "task/dual");
    assert.equal(row?.pullRequestNumber, 12);
    assert.equal(row?.pullRequestUrl, "https://github.com/acme/x/pull/12");

    // Retry-with-new-branch style transition: new branch, PR cleared.
    const fresh = await scope
      .system()
      .query(async (tx) => (await tx.select().from(tasks).where(eq(tasks.id, task!.id)))[0]!);
    const moved = await scope
      .forOrg(orgId)
      .transaction((tx) =>
        transitionStageInTx(
          fresh,
          { stageId: "development", stageKind: "DEVELOPMENT", stageVisit: 2, status: "RUNNING" },
          { branchName: "task/dual-2", pullRequestNumber: null, pullRequestUrl: null },
          tx,
          { allowFromFailed: fresh.status === "FAILED" },
        ),
      );
    assert.ok(moved);
    row = await readRow();
    assert.equal(row?.branchName, "task/dual-2");
    assert.equal(row?.pullRequestNumber, null);
    assert.equal(row?.pullRequestUrl, null);

    await scope.forOrg(orgId).transaction((tx) => updateTask(task!.id, { mergedCommitSha: "cafe01" }, tx));
    assert.equal((await readRow())?.mergedCommitSha, "cafe01");

    // Exactly one row, never touching head/base SHAs.
    const all = await scope.system().query((tx) => tx.select().from(taskRepos).where(eq(taskRepos.taskId, task!.id)));
    assert.equal(all.length, 1);
    assert.equal(all[0]!.headSha, null);
    assert.equal(all[0]!.baseSha, null);

    // syncTaskPrimaryRepo is a no-op for a Task without any repo state and a project-scoped query stays tenant isolated.
    const [bare] = await scope
      .system()
      .transaction(async (tx) => tx.insert(tasks).values({ orgId, projectId: project.id, title: "bare" }).returning());
    await scope.forOrg(orgId).transaction((tx) => syncTaskPrimaryRepo(tx, bare!));
    const bareRows = await scope.system().query((tx) =>
      tx
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, bare!.id), inArray(taskRepos.orgId, [orgId]))),
    );
    assert.equal(bareRows.length, 0);
  });
  it("keeps the repo key stable across a rename on every path, and derives it only when the row is created", async () => {
    await withMigrationLock(async () => {
      // No row yet: the synthesized fallback and the row the reconcile then creates agree.
      const lateRow = await makeProject("keylate", { repo: "First.Name" });
      const synthesized = await scope.forOrg(orgId).query((tx) => loadProjectRepos(tx, lateRow));
      assert.equal(synthesized[0]!.id, null);
      assert.equal(synthesized[0]!.key, "first-name");
      await reconcileRepoRows(rdsSimDb);
      const created = await scope.forOrg(orgId).query((tx) => loadProjectRepos(tx, lateRow));
      assert.ok(created[0]!.id);
      assert.equal(created[0]!.key, synthesized[0]!.key);

      // The row exists and an older instance renames the repository through the legacy columns only.
      const [renamed] = await scope
        .system()
        .transaction((tx) =>
          tx.update(projects).set({ repo: "Second.Name" }).where(eq(projects.id, lateRow.id)).returning(),
        );
      const beforeReconcile = await scope.forOrg(orgId).query((tx) => loadProjectRepos(tx, renamed!));
      assert.equal(beforeReconcile[0]!.repo, "Second.Name", "coordinates follow the legacy columns");
      assert.equal(beforeReconcile[0]!.key, "first-name", "the stored key wins over a re-derived one");

      await reconcileRepoRows(rdsSimDb);
      const [afterReconcile] = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, lateRow.id)));
      assert.equal(afterReconcile?.repo, "Second.Name");
      assert.equal(afterReconcile?.key, "first-name", "the reconcile UPDATE never rewrites the key");

      // The dual-write path agrees with the reconcile path.
      const [renamedAgain] = await scope
        .system()
        .transaction((tx) =>
          tx.update(projects).set({ repo: "Third.Name" }).where(eq(projects.id, lateRow.id)).returning(),
        );
      const synced = await scope.forOrg(orgId).transaction((tx) => syncProjectPrimaryRepo(tx, renamedAgain!));
      assert.equal(synced.repo, "Third.Name");
      assert.equal(synced.key, "first-name");
      assert.deepEqual(toRepoSnapshot(await scope.forOrg(orgId).query((tx) => loadProjectRepos(tx, renamedAgain!))), [
        { key: "first-name", owner: "acme", repo: "Third.Name", defaultBranch: "main" },
      ]);

      // A project that only gets its row after the rename is keyed by the name it has at that moment.
      const renamedFirst = await makeProject("keyrenamed", { repo: "Old.Name" });
      await scope
        .system()
        .transaction((tx) => tx.update(projects).set({ repo: "New.Name" }).where(eq(projects.id, renamedFirst.id)));
      await reconcileRepoRows(rdsSimDb);
      const [lateKeyed] = await scope
        .system()
        .query((tx) => tx.select().from(projectRepos).where(eq(projectRepos.projectId, renamedFirst.id)));
      assert.equal(lateKeyed?.key, "new-name");
    });
  });

  it("boots through a failing repo reconcile (logged, zero counts) while a successful one still reports its counts", async () => {
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const result = await runMigrations({
        reconcile: async () => {
          throw new Error("reconcile exploded");
        },
      });
      assert.deepEqual(result, {
        projectReposInserted: 0,
        projectReposUpdated: 0,
        taskReposInserted: 0,
        taskReposUpdated: 0,
      });
    } finally {
      console.error = originalError;
    }
    assert.ok(
      errors.some((args) => /REPO RECONCILE FAILED/.test(String(args[0])) && args[1] instanceof Error),
      "the failure is logged loudly with the error",
    );

    const passthrough = await runMigrations({
      reconcile: async () => ({
        projectReposInserted: 3,
        projectReposUpdated: 2,
        taskReposInserted: 1,
        taskReposUpdated: 0,
      }),
    });
    assert.equal(passthrough.projectReposInserted, 3);
    // The advisory lock is released on both paths: a plain boot still completes.
    await runMigrations();
  });
});

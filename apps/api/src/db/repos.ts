import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { RepoSnapshotEntry } from "@sdlc-ai/shared";
import { HttpError } from "../errors.js";
import type { Db } from "./index.js";
import { projectRepos, projects, taskRepos, type ProjectRepoRow, type ProjectRow, type TaskRow } from "./schema.js";
import type { DbExecutor } from "./tenant.js";

/**
 * Phase 1 of the multi-repo plan: a Project may own at most this many non-removed repositories.
 * The pipeline only understands one repository until Phase 3 lifts this cap; raising it earlier
 * would let users create projects whose extra repositories are silently ignored.
 */
export const MAX_REPOS_PER_PROJECT = 1;

export const PROJECT_REPO_LIMIT_ERROR_CODE = "PROJECT_REPO_LIMIT";

export function projectRepoLimitMessage(): string {
  return `A project can have at most ${MAX_REPOS_PER_PROJECT} repository until multi-repo pipelines are supported.`;
}

/** Throws a 409 when adding another repository would exceed `MAX_REPOS_PER_PROJECT`. */
export function assertWithinRepoLimit(currentNonRemovedCount: number): void {
  if (currentNonRemovedCount + 1 > MAX_REPOS_PER_PROJECT) {
    throw new HttpError(409, projectRepoLimitMessage(), PROJECT_REPO_LIMIT_ERROR_CODE);
  }
}

/**
 * A repository as seen by runtime code. `id` is null only for the synthesized primary of a project
 * whose `project_repos` row has not been written yet (an older API instance created it).
 */
export interface ProjectRepoRecord {
  id: string | null;
  key: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  githubInstallationId: string | null;
  isPrimary: boolean;
  position: number;
}

type LegacyRepoColumns = Pick<ProjectRow, "owner" | "repo" | "defaultBranch" | "githubInstallationId">;

/**
 * Repo key derived from the repository name. The SQL in migration 0006 and in `reconcileRepoRows`
 * mirrors this expression, so a row created by either path has the same key.
 *
 * Key semantics (ADR 0009, MULTI_REPO_PLAN section 1): the key is a STABLE identifier. Config, the
 * workspace layout and Task snapshots refer to a repository by key, so the key is derived from the
 * repository name exactly once, when the `project_repos` row is created, and is never rewritten when
 * the repository is later renamed or re-pointed (`syncProjectPrimaryRepo` and the reconcile UPDATE
 * leave it alone on purpose). The stored row is authoritative. `legacyPrimaryRepo` only stands in
 * while no row exists, and yields the key that row will be created with.
 */
export function repoKeyFromName(repo: string): string {
  const slug = repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "primary";
}

export function legacyPrimaryRepo(project: LegacyRepoColumns): ProjectRepoRecord {
  return {
    id: null,
    key: repoKeyFromName(project.repo),
    owner: project.owner,
    repo: project.repo,
    defaultBranch: project.defaultBranch,
    githubInstallationId: project.githubInstallationId,
    isPrimary: true,
    position: 0,
  };
}

function toRecord(row: ProjectRepoRow): ProjectRepoRecord {
  return {
    id: row.id,
    key: row.key,
    owner: row.owner,
    repo: row.repo,
    defaultBranch: row.defaultBranch,
    githubInstallationId: row.githubInstallationId,
    isPrimary: row.isPrimary,
    position: row.position,
  };
}

/**
 * Builds the repo set from `project_repos` rows. The legacy `projects` columns stay the source of
 * truth for the primary repository in this phase, so they override the primary row's coordinates.
 * A project with no primary row yet (not backfilled) gets a synthesized one.
 */
export function buildProjectRepos(
  project: LegacyRepoColumns,
  rows: readonly Pick<
    ProjectRepoRow,
    "id" | "key" | "owner" | "repo" | "defaultBranch" | "githubInstallationId" | "isPrimary" | "position"
  >[],
): ProjectRepoRecord[] {
  const records = rows.map((row) => toRecord(row as ProjectRepoRow));
  const primary = records.find((r) => r.isPrimary);
  const legacy = legacyPrimaryRepo(project);
  if (!primary) {
    return [legacy, ...records.filter((r) => !r.isPrimary)].sort((a, b) => a.position - b.position);
  }
  Object.assign(primary, {
    owner: legacy.owner,
    repo: legacy.repo,
    defaultBranch: legacy.defaultBranch,
    githubInstallationId: legacy.githubInstallationId,
  });
  return records.sort((a, b) => a.position - b.position);
}

export async function loadProjectRepos(
  tx: DbExecutor,
  project: Pick<ProjectRow, "id" | "orgId"> & LegacyRepoColumns,
): Promise<ProjectRepoRecord[]> {
  const rows = await tx
    .select()
    .from(projectRepos)
    .where(
      and(
        eq(projectRepos.orgId, project.orgId),
        eq(projectRepos.projectId, project.id),
        isNull(projectRepos.removedAt),
      ),
    )
    .orderBy(asc(projectRepos.position), asc(projectRepos.createdAt));
  return buildProjectRepos(project, rows);
}

export function toRepoSnapshot(repos: readonly ProjectRepoRecord[]): RepoSnapshotEntry[] {
  return repos.map((r) => ({ key: r.key, owner: r.owner, repo: r.repo, defaultBranch: r.defaultBranch }));
}

export interface NewProjectRepoInput {
  orgId: string;
  projectId: string;
  key: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  githubInstallationId: string | null;
  isPrimary: boolean;
  position: number;
}

/**
 * The only function that inserts `project_repos` rows. It enforces `MAX_REPOS_PER_PROJECT` against
 * the non-removed rows of the project, so every present and future writer is capped.
 */
export async function insertProjectRepo(tx: DbExecutor, input: NewProjectRepoInput): Promise<ProjectRepoRow>;
export async function insertProjectRepo(
  tx: DbExecutor,
  input: NewProjectRepoInput,
  options: { ignoreConflict: true },
): Promise<ProjectRepoRow | null>;
export async function insertProjectRepo(
  tx: DbExecutor,
  input: NewProjectRepoInput,
  options?: { ignoreConflict?: boolean },
): Promise<ProjectRepoRow | null> {
  const existing = await tx
    .select({ id: projectRepos.id })
    .from(projectRepos)
    .where(
      and(
        eq(projectRepos.orgId, input.orgId),
        eq(projectRepos.projectId, input.projectId),
        isNull(projectRepos.removedAt),
      ),
    );
  assertWithinRepoLimit(existing.length);
  if (options?.ignoreConflict) {
    const [row] = await tx.insert(projectRepos).values(input).onConflictDoNothing().returning();
    return row ?? null;
  }
  const [row] = await tx.insert(projectRepos).values(input).returning();
  return row!;
}

/** Dual-write: makes the primary `project_repos` row mirror the legacy `projects` columns. */
export async function syncProjectPrimaryRepo(tx: DbExecutor, project: ProjectRow): Promise<ProjectRepoRow> {
  const [primary] = await tx
    .select()
    .from(projectRepos)
    .where(
      and(
        eq(projectRepos.orgId, project.orgId),
        eq(projectRepos.projectId, project.id),
        eq(projectRepos.isPrimary, true),
        isNull(projectRepos.removedAt),
      ),
    )
    .limit(1);

  if (!primary) {
    // A concurrent writer (the boot-time reconcile, another API instance) may create the primary row
    // between the SELECT above and this INSERT; ON CONFLICT DO NOTHING waits for it and we re-read.
    const inserted = await insertProjectRepo(
      tx,
      {
        orgId: project.orgId,
        projectId: project.id,
        key: repoKeyFromName(project.repo),
        owner: project.owner,
        repo: project.repo,
        defaultBranch: project.defaultBranch,
        githubInstallationId: project.githubInstallationId,
        isPrimary: true,
        position: 0,
      },
      { ignoreConflict: true },
    );
    if (inserted) return inserted;
    const [concurrent] = await tx
      .select()
      .from(projectRepos)
      .where(
        and(
          eq(projectRepos.orgId, project.orgId),
          eq(projectRepos.projectId, project.id),
          eq(projectRepos.isPrimary, true),
          isNull(projectRepos.removedAt),
        ),
      )
      .limit(1);
    if (!concurrent) {
      throw new Error(`Could not create the primary repository row for project ${project.id}`);
    }
    return concurrent;
  }

  if (
    primary.owner === project.owner &&
    primary.repo === project.repo &&
    primary.defaultBranch === project.defaultBranch &&
    primary.githubInstallationId === project.githubInstallationId
  ) {
    return primary;
  }
  // `key` is deliberately not updated: it is stable across renames (see `repoKeyFromName`).
  const [updated] = await tx
    .update(projectRepos)
    .set({
      owner: project.owner,
      repo: project.repo,
      defaultBranch: project.defaultBranch,
      githubInstallationId: project.githubInstallationId,
      updatedAt: new Date(),
    })
    .where(and(eq(projectRepos.orgId, project.orgId), eq(projectRepos.id, primary.id)))
    .returning();
  return updated!;
}

/** Dual-write: points the installation of the project's primary repo at the legacy column's value. */
export async function syncPrimaryRepoInstallation(
  tx: DbExecutor,
  orgId: string,
  projectId: string,
  githubInstallationId: string | null,
): Promise<void> {
  await tx
    .update(projectRepos)
    .set({ githubInstallationId, updatedAt: new Date() })
    .where(
      and(
        eq(projectRepos.orgId, orgId),
        eq(projectRepos.projectId, projectId),
        eq(projectRepos.isPrimary, true),
        isNull(projectRepos.removedAt),
      ),
    );
}

type TaskLegacyRepoState = Pick<
  TaskRow,
  "id" | "orgId" | "projectId" | "branchName" | "pullRequestNumber" | "pullRequestUrl" | "mergedCommitSha"
>;

export const TASK_LEGACY_REPO_FIELDS = [
  "branchName",
  "pullRequestNumber",
  "pullRequestUrl",
  "mergedCommitSha",
] as const;

/** True when `values` writes any legacy per-repo Task column (and so requires a dual-write). */
export function touchesLegacyRepoFields(values: object): boolean {
  return TASK_LEGACY_REPO_FIELDS.some((key) => key in values);
}

/**
 * Dual-write: mirrors the Task's legacy branch / PR / merged-SHA columns onto its primary-repo
 * `task_repos` row. Rows exist only once the Task has a branch, PR or merged SHA. `head_sha` and
 * `base_sha` are never touched here.
 */
export async function syncTaskPrimaryRepo(tx: DbExecutor, task: TaskLegacyRepoState): Promise<void> {
  const hasState = task.branchName != null || task.pullRequestNumber != null || task.mergedCommitSha != null;

  let [primary] = await tx
    .select({ id: projectRepos.id })
    .from(projectRepos)
    .where(
      and(
        eq(projectRepos.orgId, task.orgId),
        eq(projectRepos.projectId, task.projectId),
        eq(projectRepos.isPrimary, true),
        isNull(projectRepos.removedAt),
      ),
    )
    .limit(1);

  if (!primary) {
    const [project] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.orgId, task.orgId), eq(projects.id, task.projectId)))
      .limit(1);
    if (!project) return;
    primary = await syncProjectPrimaryRepo(tx, project);
  }

  const now = new Date();
  if (!hasState) {
    await tx
      .update(taskRepos)
      .set({
        branchName: null,
        pullRequestNumber: null,
        pullRequestUrl: null,
        mergedCommitSha: null,
        updatedAt: now,
      })
      .where(
        and(eq(taskRepos.orgId, task.orgId), eq(taskRepos.taskId, task.id), eq(taskRepos.projectRepoId, primary.id)),
      );
    return;
  }

  await tx
    .insert(taskRepos)
    .values({
      orgId: task.orgId,
      taskId: task.id,
      projectRepoId: primary.id,
      branchName: task.branchName,
      pullRequestNumber: task.pullRequestNumber,
      pullRequestUrl: task.pullRequestUrl,
      mergedCommitSha: task.mergedCommitSha,
    })
    .onConflictDoUpdate({
      target: [taskRepos.taskId, taskRepos.projectRepoId],
      set: {
        branchName: task.branchName,
        pullRequestNumber: task.pullRequestNumber,
        pullRequestUrl: task.pullRequestUrl,
        mergedCommitSha: task.mergedCommitSha,
        updatedAt: now,
      },
    });
}

export interface RepoReconcileResult {
  projectReposInserted: number;
  projectReposUpdated: number;
  taskReposInserted: number;
  taskReposUpdated: number;
}

const KEY_FROM_REPO_SQL = sql`coalesce(nullif(trim(both '-' from lower(regexp_replace(p.repo, '[^a-zA-Z0-9]+', '-', 'g'))), ''), 'primary')`;

/**
 * Idempotent boot-time reconcile. Fills `project_repos` / `task_repos` rows missing for projects
 * and Tasks written by older API instances (which only know the legacy columns), and re-aligns
 * primary-repo rows that drifted from the legacy columns, which remain the source of truth until
 * the legacy columns are dropped. Runs with `app.rls_bypass` set locally because `projects` and
 * `tasks` are FORCE ROW LEVEL SECURITY and boot has no tenant setting.
 *
 * Phase 3 must stop re-aligning once non-primary rows or per-repo state can diverge on purpose.
 */
export async function reconcileRepoRows(database: Db): Promise<RepoReconcileResult> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await reconcileRepoRowsOnce(database);
    } catch (err) {
      // The statements run against a snapshot, so a project or organization deleted (or a row inserted) by a
      // concurrent transaction before our writes land surfaces as a foreign-key, unique or deadlock error.
      // The reconcile is idempotent: retry against a fresh snapshot.
      if (attempt >= RECONCILE_MAX_ATTEMPTS || !isRetryableReconcileError(err)) throw err;
    }
  }
}

const RECONCILE_MAX_ATTEMPTS = 5;
const RETRYABLE_PG_CODES = new Set(["23503", "23505", "40001", "40P01"]);

// Not `isPgUniqueViolation` (db/errors.ts): this matches a set of retryable codes, not only 23505.
function isRetryableReconcileError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    if ("code" in current && typeof current.code === "string" && RETRYABLE_PG_CODES.has(current.code)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

async function reconcileRepoRowsOnce(database: Db): Promise<RepoReconcileResult> {
  return database.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.rls_bypass', 'on', true)`);

    const insertedProjectRepos = await tx.execute(sql`
      INSERT INTO project_repos (org_id, project_id, key, owner, repo, default_branch, github_installation_id, is_primary, position)
      SELECT p.org_id, p.id, ${KEY_FROM_REPO_SQL}, p.owner, p.repo, p.default_branch, p.github_installation_id, true, 0
      FROM projects p
      WHERE NOT EXISTS (
        SELECT 1 FROM project_repos r WHERE r.project_id = p.id AND r.is_primary AND r.removed_at IS NULL
      )
      ON CONFLICT DO NOTHING
      RETURNING id
    `);

    // `key` is deliberately not re-derived here: it is stable across renames (see `repoKeyFromName`).
    const updatedProjectRepos = await tx.execute(sql`
      UPDATE project_repos r
      SET owner = p.owner, repo = p.repo, default_branch = p.default_branch,
          github_installation_id = p.github_installation_id, updated_at = now()
      FROM projects p
      WHERE r.project_id = p.id AND r.org_id = p.org_id AND r.is_primary AND r.removed_at IS NULL
        AND (r.owner, r.repo, r.default_branch, r.github_installation_id)
          IS DISTINCT FROM (p.owner, p.repo, p.default_branch, p.github_installation_id)
      RETURNING r.id
    `);

    const insertedTaskRepos = await tx.execute(sql`
      INSERT INTO task_repos (org_id, task_id, project_repo_id, branch_name, pull_request_number, pull_request_url, merged_commit_sha)
      SELECT t.org_id, t.id, r.id, t.branch_name, t.pull_request_number, t.pull_request_url, t.merged_commit_sha
      FROM tasks t
      JOIN project_repos r
        ON r.project_id = t.project_id AND r.org_id = t.org_id AND r.is_primary AND r.removed_at IS NULL
      WHERE (t.branch_name IS NOT NULL OR t.pull_request_number IS NOT NULL OR t.merged_commit_sha IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM task_repos tr WHERE tr.task_id = t.id AND tr.project_repo_id = r.id)
      ON CONFLICT DO NOTHING
      RETURNING id
    `);

    const updatedTaskRepos = await tx.execute(sql`
      UPDATE task_repos tr
      SET branch_name = t.branch_name, pull_request_number = t.pull_request_number,
          pull_request_url = t.pull_request_url, merged_commit_sha = t.merged_commit_sha, updated_at = now()
      FROM tasks t
      JOIN project_repos r
        ON r.project_id = t.project_id AND r.org_id = t.org_id AND r.is_primary AND r.removed_at IS NULL
      WHERE tr.task_id = t.id AND tr.project_repo_id = r.id AND tr.org_id = t.org_id
        AND (tr.branch_name, tr.pull_request_number, tr.pull_request_url, tr.merged_commit_sha)
          IS DISTINCT FROM (t.branch_name, t.pull_request_number, t.pull_request_url, t.merged_commit_sha)
      RETURNING tr.id
    `);

    await tx.execute(sql`SELECT set_config('app.rls_bypass', 'off', true)`);

    return {
      projectReposInserted: insertedProjectRepos.length,
      projectReposUpdated: updatedProjectRepos.length,
      taskReposInserted: insertedTaskRepos.length,
      taskReposUpdated: updatedTaskRepos.length,
    };
  });
}

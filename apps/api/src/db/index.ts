import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../env.js";
import { reconcileRepoRows, type RepoReconcileResult } from "./repos.js";
import * as schema from "./schema.js";

// Serverless Postgres (Neon) drops idle connections; recycle ours first so polls never hit a dead socket.
const client = postgres(env.DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  max_lifetime: 60 * 30,
  connect_timeout: 30,
  onnotice: () => undefined,
});
export const db = drizzle(client, { schema });
export type Db = typeof db;

// Arbitrary but stable advisory-lock id so concurrent API boots never race on Drizzle DDL.
export const MIGRATION_ADVISORY_LOCK_ID = 73420911;

const EMPTY_REPO_RECONCILE: RepoReconcileResult = {
  projectReposInserted: 0,
  projectReposUpdated: 0,
  taskReposInserted: 0,
  taskReposUpdated: 0,
};

/**
 * Applies pending migrations, then reconciles `project_repos` / `task_repos` rows for projects and
 * Tasks written by older API instances. Both run under the same advisory lock.
 *
 * A migration failure is fatal (the schema would not match the code). A reconcile failure is not:
 * the reconcile only repairs rows the dual-writes and the synthesized primary-repo fallback already
 * cover, so the API logs loudly and boots with zero counts instead of taking the service down.
 */
export async function runMigrations(
  options: { reconcile?: (database: Db) => Promise<RepoReconcileResult> } = {},
): Promise<RepoReconcileResult> {
  const reconcile = options.reconcile ?? reconcileRepoRows;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const lockClient = postgres(env.DATABASE_URL, {
    max: 1,
    idle_timeout: 20,
    connect_timeout: 30,
    onnotice: () => undefined,
  });

  try {
    await lockClient`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID})`;
    await migrate(db, { migrationsFolder: path.resolve(here, "../../drizzle") });
    try {
      return await reconcile(db);
    } catch (err) {
      console.error(
        "[db] REPO RECONCILE FAILED — continuing boot without it. project_repos / task_repos may lag the legacy columns until the next successful boot:",
        err,
      );
      return { ...EMPTY_REPO_RECONCILE };
    }
  } finally {
    await lockClient`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID})`.catch(() => undefined);
    await lockClient.end({ timeout: 5 }).catch(() => undefined);
  }
}

export async function closeDb() {
  await client.end({ timeout: 5 });
}

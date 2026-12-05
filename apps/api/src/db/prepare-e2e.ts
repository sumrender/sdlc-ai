import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { like } from "drizzle-orm";
import postgres from "postgres";

export interface IsolatedDbTarget {
  dbName: string;
  adminUrl: string;
}

/** Reads DATABASE_URL from `<repoRoot>/.env` without mutating `process.env`. */
export function readDotEnvDatabaseUrl(repoRoot: string): string | undefined {
  const envPath = path.resolve(repoRoot, ".env");
  if (!fs.existsSync(envPath)) return undefined;
  const content = fs.readFileSync(envPath, "utf8");
  let found: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("DATABASE_URL=")) continue;
    const rawVal = line.slice("DATABASE_URL=".length).trim();
    const unquoted =
      (rawVal.startsWith("\"") && rawVal.endsWith("\"")) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;
    if (unquoted.length > 0) found = unquoted;
  }
  return found;
}

function parseDatabaseName(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const name = parsed.pathname.replace(/^\//, "");
    return name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Refuses to reset any shared/dev database unless `allowShared` is explicitly true. */
export function assertIsolatedE2eDatabase(
  targetUrl: string,
  options: { protectedDbName?: string; allowShared?: boolean } = {},
): IsolatedDbTarget {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Refusing E2E DB prep: invalid DATABASE_URL "${targetUrl}"`);
  }

  const dbName = parsed.pathname.replace(/^\//, "");
  if (!/^[a-zA-Z0-9_]+$/.test(dbName)) {
    throw new Error(`Refusing E2E DB prep: invalid database name "${dbName}"`);
  }

  if (options.allowShared !== true) {
    if (dbName === "sdlc" || (options.protectedDbName && dbName === options.protectedDbName)) {
      throw new Error(
        `Refusing E2E DB prep against protected database "${dbName}". Use an *_e2e database (or set E2E_ALLOW_SHARED_DB=true explicitly).`,
      );
    }
    if (!(dbName.endsWith("_e2e") || dbName.endsWith("_test"))) {
      throw new Error(
        `Refusing E2E DB prep: database "${dbName}" must end with "_e2e" or "_test" so dev data cannot be wiped.`,
      );
    }
  }

  const adminUrl = new URL(parsed.toString());
  adminUrl.pathname = "/postgres";
  return { dbName, adminUrl: adminUrl.toString() };
}

/** Refuses to wipe repository root or default dev artifact directories during E2E prep. */
export function assertIsolatedArtifactsDir(artifactsDir: string, repoRoot: string): string {
  const resolved = path.resolve(artifactsDir);
  const forbidden = new Set([
    path.resolve(repoRoot),
    path.resolve(repoRoot, "artifacts"),
    path.resolve(repoRoot, "apps/api/artifacts"),
  ]);
  if (forbidden.has(resolved)) {
    throw new Error(`Refusing E2E artifacts reset on protected directory "${resolved}"`);
  }
  return resolved;
}

/** Ensures the isolated E2E database and artifacts directory exist, migrated, and freshly seeded. */
export async function prepareE2eDatabase(): Promise<void> {
  const targetUrl = process.env.DATABASE_URL;
  const artifactsDir = process.env.ARTIFACTS_DIR;
  if (!targetUrl) {
    throw new Error("prepare-e2e requires DATABASE_URL to be explicitly set to an isolated E2E database.");
  }
  if (!artifactsDir) {
    throw new Error("prepare-e2e requires ARTIFACTS_DIR to be explicitly set to an isolated directory.");
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../../..");
  const dotEnvDbUrl = readDotEnvDatabaseUrl(repoRoot);
  const protectedDbName = dotEnvDbUrl ? parseDatabaseName(dotEnvDbUrl) : "sdlc";

  const { dbName, adminUrl } = assertIsolatedE2eDatabase(targetUrl, {
    protectedDbName,
    allowShared: process.env.E2E_ALLOW_SHARED_DB === "true",
  });
  const resolvedArtifactsDir = assertIsolatedArtifactsDir(artifactsDir, repoRoot);

  const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 30, onnotice: () => undefined });
  try {
    const existing = await adminSql<{ datname: string }[]>`
      SELECT datname FROM pg_database WHERE datname = ${dbName}
    `;
    if (existing.length === 0) {
      await adminSql.unsafe(`CREATE DATABASE "${dbName}"`);
      console.log(`[e2e] Created isolated Postgres database "${dbName}"`);
    }
  } finally {
    await adminSql.end({ timeout: 5 });
  }

  fs.rmSync(resolvedArtifactsDir, { recursive: true, force: true });
  fs.mkdirSync(resolvedArtifactsDir, { recursive: true });

  const [{ closeDb, db, runMigrations }, { createDbScope }, { projects }, { seedDatabase }, { createArtifactStore }] =
    await Promise.all([
      import("./index.js"),
      import("./tenant.js"),
      import("./schema.js"),
      import("../seed.js"),
      import("../artifacts/store.js"),
    ]);

  try {
    await runMigrations();
    const dbScope = createDbScope(db);
    await dbScope.system().transaction(async (tx) => {
      await tx.delete(projects).where(like(projects.slug, "e2e-proj-%"));
    });
    const store = createArtifactStore({ kind: "fs", dir: resolvedArtifactsDir });
    await seedDatabase({ dbInstance: db, store, reset: true });
    console.log(`[e2e] Prepared isolated database "${dbName}" and artifacts at "${resolvedArtifactsDir}".`);
  } finally {
    await closeDb().catch(() => undefined);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  prepareE2eDatabase().catch((err) => {
    console.error("[e2e] Failed to prepare isolated E2E database:", err);
    process.exit(1);
  });
}

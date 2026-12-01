import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../env.js";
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
const MIGRATION_ADVISORY_LOCK_ID = 73420911;

export async function runMigrations() {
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
  } finally {
    await lockClient`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID})`.catch(() => undefined);
    await lockClient.end({ timeout: 5 }).catch(() => undefined);
  }
}

export async function closeDb() {
  await client.end({ timeout: 5 });
}

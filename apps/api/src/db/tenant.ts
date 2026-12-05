import { sql } from "drizzle-orm";
import { HttpError } from "../errors.js";
import type { Db } from "./index.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Transaction handle passed to callbacks inside `TenantDb` and `SystemDb`. */
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Either the root Drizzle instance or an active transaction handle. */
export type DbExecutor = Db | DbTx;

/** Organization-scoped database executor bound to PostgreSQL RLS via `sdlc_app`. */
export interface TenantDb {
  readonly orgId: string;
  transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
  query<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
}

/** Privileged database executor for cross-org auth, lookup, and background system work. */
export interface SystemDb {
  transaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
  query<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
}

/** Factory producing org-scoped (`forOrg`) and system-scoped (`system`) executors. */
export interface DbScope {
  forOrg(orgId: string): TenantDb;
  system(): SystemDb;
}

/**
 * Creates a `DbScope` wrapping `database`.
 *
 * Lazily probes once whether `SET LOCAL ROLE sdlc_app` succeeds; in production,
 * inability to assume `sdlc_app` throws rather than silently running without
 * least-privilege enforcement.
 */
export function createDbScope(database: Db): DbScope {
  let canAssumeAppRolePromise: Promise<boolean> | null = null;

  const canAssumeAppRole = (): Promise<boolean> => {
    if (!canAssumeAppRolePromise) {
      canAssumeAppRolePromise = (async () => {
        try {
          await database.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL ROLE sdlc_app`);
          });
          return true;
        } catch (err) {
          if (process.env.NODE_ENV === "production") {
            throw new Error(
              `Database role sdlc_app could not be assumed in production: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          return false;
        }
      })().catch((err) => {
        canAssumeAppRolePromise = null;
        throw err;
      });
    }
    return canAssumeAppRolePromise;
  };

  return {
    forOrg(orgId: string): TenantDb {
      if (!UUID_RE.test(orgId)) {
        throw new HttpError(400, "Invalid organization ID");
      }

      const runInOrg = async <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> => {
        const useAppRole = await canAssumeAppRole();
        return database.transaction(async (tx) => {
          if (useAppRole) {
            await tx.execute(sql`SET LOCAL ROLE sdlc_app`);
          }
          await tx.execute(sql`SELECT set_config('app.rls_bypass', 'off', true)`);
          await tx.execute(sql`SELECT set_config('app.current_org_id', ${orgId}, true)`);
          return fn(tx);
        });
      };

      return {
        orgId,
        transaction: runInOrg,
        query: runInOrg,
      };
    },

    system(): SystemDb {
      const runSystem = async <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> => {
        return database.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('app.rls_bypass', 'on', true)`);
          return fn(tx);
        });
      };

      return {
        transaction: runSystem,
        query: runSystem,
      };
    },
  };
}

import { eq } from "drizzle-orm";
import { agentRuns, e2eRuns, taskPreviews, testRuns } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";

/**
 * Whether the run a run token was minted for may still use the control plane.
 * - `active`: queued/running/paused (or a starting/running preview).
 * - `ended`: reached a terminal state at `endedAt` (null when the timestamp is unknown).
 * - `unknown`: no such run exists.
 */
export type RunLiveness =
  | { state: "active" }
  | { state: "ended"; endedAt: Date | null }
  | { state: "unknown" };

export type RunLivenessProbe = (runId: string) => Promise<RunLiveness>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["QUEUED", "RUNNING", "PAUSED"]);
const ACTIVE_PREVIEW_STATUSES: ReadonlySet<string> = new Set(["STARTING", "RUNNING"]);

/**
 * Decides whether a finished run may still perform an action.
 * `graceMs` > 0 lets a worker flush final uploads right after the control
 * plane marked the run terminal (e.g. cancellation racing the last artifact).
 */
export function isRunUsable(liveness: RunLiveness, graceMs: number, nowMs: number): boolean {
  if (liveness.state === "active") return true;
  if (liveness.state === "unknown") return false;
  if (graceMs <= 0 || !liveness.endedAt) return false;
  return nowMs - liveness.endedAt.getTime() <= graceMs;
}

function fromRunRow(row: { status: string; completedAt: Date | null }): RunLiveness {
  return ACTIVE_RUN_STATUSES.has(row.status) ? { state: "active" } : { state: "ended", endedAt: row.completedAt };
}

export interface RunLivenessProbeOptions {
  /** How long a lookup result is reused (keeps the LLM/git proxies off the DB hot path). */
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

/**
 * Builds a liveness probe over every table a run token's `runId` can refer to
 * (agent runs, verify/command test runs, feature previews, standalone E2E runs).
 */
export function createRunLivenessProbe(dbScope: DbScope, options: RunLivenessProbeOptions = {}): RunLivenessProbe {
  const cacheTtlMs = options.cacheTtlMs ?? 3_000;
  const maxCacheEntries = options.maxCacheEntries ?? 2_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; value: RunLiveness }>();

  const lookup = async (runId: string): Promise<RunLiveness> => {
    if (!UUID_RE.test(runId)) return { state: "unknown" };
    return dbScope.system().query(async (tx) => {
      const [agentRun] = await tx
        .select({ status: agentRuns.status, completedAt: agentRuns.completedAt })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1);
      if (agentRun) return fromRunRow(agentRun);

      const [testRun] = await tx
        .select({ status: testRuns.status, completedAt: testRuns.completedAt })
        .from(testRuns)
        .where(eq(testRuns.id, runId))
        .limit(1);
      if (testRun) return fromRunRow(testRun);

      const [preview] = await tx
        .select({ status: taskPreviews.status, stoppedAt: taskPreviews.stoppedAt })
        .from(taskPreviews)
        .where(eq(taskPreviews.id, runId))
        .limit(1);
      if (preview) {
        return ACTIVE_PREVIEW_STATUSES.has(preview.status)
          ? { state: "active" }
          : { state: "ended", endedAt: preview.stoppedAt };
      }

      const [e2eRun] = await tx
        .select({ status: e2eRuns.status, completedAt: e2eRuns.completedAt })
        .from(e2eRuns)
        .where(eq(e2eRuns.id, runId))
        .limit(1);
      if (e2eRun) return fromRunRow(e2eRun);

      return { state: "unknown" };
    });
  };

  return async (runId) => {
    const at = now();
    const hit = cache.get(runId);
    if (hit && at - hit.at < cacheTtlMs) return hit.value;

    const value = await lookup(runId);
    if (cacheTtlMs > 0) {
      cache.delete(runId);
      if (cache.size >= maxCacheEntries) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(runId, { at, value });
    }
    return value;
  };
}

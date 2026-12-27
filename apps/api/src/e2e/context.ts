import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import type { E2eLogLine, RunSpec } from "@sdlc-ai/shared";
import { e2eRuns, type E2eRunRow } from "../db/schema.js";
import { errorMessage, HttpError } from "../errors.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { Deps } from "../pipeline/deps.js";
import { isUuid } from "../pipeline/tasks.js";

export interface EphemeralE2EServiceOptions {
  maxConcurrentRuns?: number;
  controlPlanePublicUrl?: string;
  reconcileGraceMs?: number;
}

interface BufferedLogs {
  orgId: string;
  projectId: string;
  bytes: number;
  lines: E2eLogLine[];
  nextSeq: number;
  /** `nextSeq` when the lines were last stored as the run's log artifact; equal to it when nothing is unstored. */
  storedSeq: number;
}

/** Settled runs whose output could not be stored keep their buffer, the only copy, up to this many. */
const MAX_UNSTORED_LOG_BUFFERS = 20;

export type E2eLogEvent =
  | { kind: "line"; line: E2eLogLine }
  | { kind: "done"; status: E2eRunRow["status"] };

export interface E2eRunMeta {
  orgId: string;
  projectId: string;
  componentIds: string[];
}

export function isTerminalRunStatus(status: E2eRunRow["status"]): boolean {
  return status === "COMPLETED" || status === "FAILED" || status === "TIMED_OUT" || status === "CANCELLED";
}

/**
 * In-memory, per-process E2E state. There is exactly one instance per `EphemeralE2EService`, owned by its
 * `E2eContext`; collaborators read and mutate it through `ctx.state` and never copy these maps.
 */
export class E2eRunState {
  readonly activeRunSpecs = new Map<string, RunSpec>();
  readonly runMeta = new Map<string, E2eRunMeta>();
  readonly cancelledRuns = new Set<string>();
  readonly logBuffers = new Map<string, BufferedLogs>();
  readonly logEmitter = new EventEmitter();
  readonly missingOrExitedSince = new Map<string, number>();
  /** Settled runs still holding a buffer because storing it failed, oldest first. */
  readonly unstoredLogRuns = new Set<string>();

  constructor() {
    this.logEmitter.setMaxListeners(0);
  }
}

/** What the E2E collaborators share: dependencies, settings and the single owner of in-memory state. */
export class E2eContext {
  readonly deps: Deps;
  readonly controlPlanePublicUrl: string;
  readonly maxConcurrentRuns: number;
  readonly reconcileGraceMs: number;
  readonly state = new E2eRunState();

  constructor(deps: Deps, options: EphemeralE2EServiceOptions) {
    this.deps = deps;
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? deps.settings.controlPlaneUrl).replace(/\/+$/, "");
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? deps.settings.e2e.maxConcurrentRuns;
    this.reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000;
  }

  async isE2eRun(runId: string): Promise<boolean> {
    if (this.state.activeRunSpecs.has(runId) || this.state.runMeta.has(runId)) return true;
    if (!isUuid(runId)) return false;
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select({ id: e2eRuns.id }).from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    return Boolean(row);
  }

  /** Drops every per-run in-memory entry that is only needed while the run is active, its stored output included. */
  releaseRunState(runId: string): void {
    this.state.activeRunSpecs.delete(runId);
    this.state.runMeta.delete(runId);
    this.state.missingOrExitedSince.delete(runId);
    this.releaseLogBuffer(runId);
  }

  private releaseLogBuffer(runId: string): void {
    const { logBuffers, unstoredLogRuns } = this.state;
    const buffer = logBuffers.get(runId);
    if (!buffer) return;
    if (buffer.storedSeq === buffer.nextSeq) {
      logBuffers.delete(runId);
      unstoredLogRuns.delete(runId);
      return;
    }
    unstoredLogRuns.add(runId);
    for (const oldest of unstoredLogRuns) {
      if (unstoredLogRuns.size <= MAX_UNSTORED_LOG_BUFFERS) break;
      unstoredLogRuns.delete(oldest);
      logBuffers.delete(oldest);
    }
  }

  /**
   * Org, project and components of a run, from memory or its row. `settled` runs are never cached, so a
   * late log batch or upload cannot re-create state that was released when the run finished.
   */
  async resolveRunMeta(runId: string): Promise<{ meta: E2eRunMeta; settled: boolean } | null> {
    const cached = this.state.runMeta.get(runId);
    if (cached) return { meta: cached, settled: false };
    if (!isUuid(runId)) return null;
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx
        .select({
          orgId: e2eRuns.orgId,
          projectId: e2eRuns.projectId,
          componentIds: e2eRuns.componentIds,
          status: e2eRuns.status,
        })
        .from(e2eRuns)
        .where(eq(e2eRuns.id, runId))
        .limit(1),
    );
    if (!row) return null;
    const meta: E2eRunMeta = { orgId: row.orgId, projectId: row.projectId, componentIds: row.componentIds };
    const settled = isTerminalRunStatus(row.status);
    if (!settled) this.state.runMeta.set(runId, meta);
    return { meta, settled };
  }

  /**
   * The project's runtime, or `null` when it cannot be loaded. A project that no longer exists is expected
   * and stays silent; anything else (DB, vault) is logged with ids and the error message only.
   */
  async projectRuntimeOrNull(
    orgId: string,
    projectId: string,
    runId: string,
    purpose: string,
  ): Promise<ProjectRuntime | null> {
    try {
      return await this.deps.registry.forProject(orgId, projectId);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) {
        console.warn(
          `[e2e] project runtime unavailable for ${purpose} on run ${runId} (org ${orgId}, project ${projectId}): ${errorMessage(err)}`,
        );
      }
      return null;
    }
  }

  emitDone(runId: string, status: E2eRunRow["status"]): void {
    this.state.logEmitter.emit(runId, { kind: "done", status } satisfies E2eLogEvent);
  }
}

import { EventEmitter } from "node:events";
import { and, eq } from "drizzle-orm";
import type { PreviewLogLine, RunSpec, TaskPreviewDto } from "@sdlc-ai/shared";
import { projects, taskPreviews, type TaskPreviewRow } from "../db/schema.js";
import { HttpError, errorMessage } from "../errors.js";
import type { TaskSandboxManager } from "../execution/sandbox-manager.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { Deps } from "../pipeline/deps.js";
import { toTaskPreviewDto } from "./dto.js";
import type { PreviewHostCache } from "./host-cache.js";
import type { PreviewHostConfig } from "./tokens.js";

/** Statuses a preview can still be settled from; STOPPED and FAILED are final and never overwritten. */
export const ACTIVE_PREVIEW_STATUSES = ["STARTING", "RUNNING", "STOPPING"] as const;

export interface PreviewMeta {
  orgId: string;
  taskId: string | null;
  projectId: string;
  previewSlug?: string;
}

export interface PreviewLogBuffer {
  taskId: string | null;
  projectId: string;
  lines: PreviewLogLine[];
}

/**
 * In-memory, per-process preview state. There is exactly one instance per `PreviewService`; collaborators
 * read and mutate it through `ctx.state` and never copy these maps.
 */
export class PreviewState {
  readonly activeRunSpecs = new Map<string, RunSpec>();
  readonly metaCache = new Map<string, PreviewMeta>();
  readonly serviceLogs = new Map<string, PreviewLogBuffer>();
  /** Emits `log:<previewId>` per service log line and `end:<previewId>` once the preview is over. */
  readonly logEmitter = new EventEmitter().setMaxListeners(0);
}

export interface PreviewContextInit {
  deps: Deps;
  hostConfig: PreviewHostConfig;
  hosts: PreviewHostCache;
  reconcileGraceMs: number;
  maxPreviewTotalLifetimeMs: number;
  sandboxManager?: TaskSandboxManager;
  isFakeVcs: (runtime: ProjectRuntime, vcsToken: string) => boolean;
  signingKey: Buffer;
}

/** Everything the preview collaborators share: dependencies, settings, in-memory state and row/DTO helpers. */
export class PreviewContext {
  readonly deps: Deps;
  readonly hostConfig: PreviewHostConfig;
  readonly hosts: PreviewHostCache;
  readonly reconcileGraceMs: number;
  readonly maxPreviewTotalLifetimeMs: number;
  readonly sandboxManager?: TaskSandboxManager;
  readonly isFakeVcs: (runtime: ProjectRuntime, vcsToken: string) => boolean;
  readonly signingKey: Buffer;
  readonly state = new PreviewState();

  constructor(init: PreviewContextInit) {
    this.deps = init.deps;
    this.hostConfig = init.hostConfig;
    this.hosts = init.hosts;
    this.reconcileGraceMs = init.reconcileGraceMs;
    this.maxPreviewTotalLifetimeMs = init.maxPreviewTotalLifetimeMs;
    this.sandboxManager = init.sandboxManager;
    this.isFakeVcs = init.isFakeVcs;
    this.signingKey = init.signingKey;
  }

  /** The latest moment a preview may still be running, however often it is extended. */
  lifetimeCapMs(row: Pick<TaskPreviewRow, "createdAt">): number {
    return row.createdAt.getTime() + this.maxPreviewTotalLifetimeMs;
  }

  /**
   * Seconds the worker may keep a preview up on its own. It covers every possible extension, which a running
   * worker is not told about: `expiresAt` is enforced here, by the control poll and the reconciler, and this
   * only bounds a worker that lost contact.
   */
  workerTimeoutSec(row: Pick<TaskPreviewRow, "createdAt" | "expiresAt">): number {
    const latestEndMs = Math.max(this.lifetimeCapMs(row), row.expiresAt.getTime());
    return Math.max(60, Math.ceil((latestEndMs - Date.now()) / 1000));
  }

  async findRow(orgId: string, previewId: string): Promise<TaskPreviewRow | undefined> {
    const [row] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, previewId)))
        .limit(1),
    );
    return row;
  }

  /** System-scoped lookup for worker callbacks, which know only the preview id. Never use it for user requests. */
  async findRowAnyOrg(previewId: string): Promise<TaskPreviewRow | undefined> {
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select().from(taskPreviews).where(eq(taskPreviews.id, previewId)).limit(1),
    );
    return row;
  }

  /**
   * The project runtime, or null when it cannot be loaded. A missing project is expected (it may have been
   * deleted meanwhile); any other failure (database, vault) is logged with `context`.
   */
  async projectRuntimeOrNull(orgId: string, projectId: string, context: string): Promise<ProjectRuntime | null> {
    try {
      return await this.deps.registry.forProject(orgId, projectId);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) {
        console.warn(
          `[preview] project runtime load failed for ${context} (project ${projectId}): ${errorMessage(err)}`,
        );
      }
      return null;
    }
  }

  /** Forgets a finished preview's spec and metadata and ends its log streams. Its buffered lines are kept. */
  endPreview(previewId: string): void {
    this.state.activeRunSpecs.delete(previewId);
    this.state.metaCache.delete(previewId);
    this.state.logEmitter.emit(`end:${previewId}`);
  }

  async resolveProjectPreviewSlug(orgId: string, projectId: string): Promise<string | null> {
    for (const meta of this.state.metaCache.values()) {
      if (meta.orgId === orgId && meta.projectId === projectId && meta.previewSlug) {
        return meta.previewSlug;
      }
    }
    const runtime = await this.projectRuntimeOrNull(orgId, projectId, "preview slug lookup");
    if (runtime) return runtime.project.previewSlug;

    const [row] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ previewSlug: projects.previewSlug })
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)))
        .limit(1),
    );
    return row?.previewSlug ?? null;
  }

  async invalidatePreviewAndProject(
    orgId: string,
    row: { slug: string; projectId: string },
    previewSlug?: string | null,
  ): Promise<void> {
    const resolvedSlug = previewSlug ?? (await this.resolveProjectPreviewSlug(orgId, row.projectId));
    this.hosts.invalidate(row.slug, resolvedSlug);
  }

  toDto(row: TaskPreviewRow, previewSlug?: string | null): TaskPreviewDto {
    return toTaskPreviewDto(row, this.hostConfig, previewSlug);
  }

  async toDtoAsync(row: TaskPreviewRow, previewSlug?: string | null): Promise<TaskPreviewDto> {
    const slug = previewSlug ?? (await this.resolveProjectPreviewSlug(row.orgId, row.projectId));
    return toTaskPreviewDto(row, this.hostConfig, slug);
  }

  /** Best-effort teardown of whatever runs the preview: its slot in the Task sandbox, or its own container. */
  async releaseExecution(row: TaskPreviewRow, reason: string): Promise<void> {
    if (row.sandboxId && this.sandboxManager) {
      await this.sandboxManager
        .sendRunControl(
          row.sandboxId,
          {
            type: "RUN_CONTROL",
            runId: row.id,
            kind: "CANCEL",
            message: reason,
          },
          row.orgId,
        )
        .catch(() => undefined);
      await this.sandboxManager.onRunCompleted(row.sandboxId, row.id).catch(() => undefined);
    } else if (row.executionRef) {
      await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
    }
  }
}

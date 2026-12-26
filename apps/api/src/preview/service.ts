import {
  MAX_PREVIEW_TTL_MINUTES,
  type PreviewLogLine,
  type PreviewSessionResponse,
  type ProjectMainPreview,
  type RunSpec,
  type StartProjectPreviewInput,
  type TaskPreviewDto,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import type { TaskPreviewRow } from "../db/schema.js";
import { env } from "../env.js";
import type { TaskSandboxManager } from "../execution/sandbox-manager.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { Deps } from "../pipeline/deps.js";
import { PreviewAllocator } from "./allocation.js";
import { PreviewContext } from "./context.js";
import { PreviewHostCache } from "./host-cache.js";
import { PreviewHostResolver } from "./host-resolver.js";
import { PreviewLauncher } from "./launcher.js";
import { PreviewLifecycle } from "./lifecycle.js";
import { PreviewLogs, type PreviewLogsContext } from "./logs.js";
import { PreviewPromotion } from "./promotion.js";
import type { ResolvedPreviewTarget } from "./proxy.js";
import { PreviewReadModel } from "./read-model.js";
import { PreviewReconciler } from "./reconciler.js";
import { PreviewRunSpecs } from "./run-spec.js";
import { PreviewSessions } from "./sessions.js";
import { derivePreviewSigningKey, resolvePreviewHostConfig, type PreviewHostConfig } from "./tokens.js";
import { PreviewWorkerCallbacks } from "./worker-callbacks.js";

export { toTaskPreviewDto } from "./dto.js";

const DEFAULT_HOST_CACHE_MAX_ENTRIES = 2_000;
/** Hard cap on how long one preview may stay up, however often it is extended. */
const DEFAULT_MAX_PREVIEW_TOTAL_LIFETIME_MINUTES = 3 * MAX_PREVIEW_TTL_MINUTES;

export interface PreviewServiceOptions {
  maxConcurrentPreviews?: number;
  /**
   * Per-organization cap on STARTING/RUNNING previews, enforced alongside the platform-wide cap so
   * one org cannot hold all capacity. Defaults to half the global cap (rounded up, at least 1).
   */
  maxConcurrentPreviewsPerOrg?: number;
  /** Maximum minutes a preview may live from creation, across all extensions. */
  maxPreviewTotalLifetimeMinutes?: number;
  /** Maximum entries kept in the host-resolution cache (oldest are evicted). */
  hostCacheMaxEntries?: number;
  hostConfig?: PreviewHostConfig;
  controlPlanePublicUrl?: string;
  reconcileGraceMs?: number;
  sandboxManager?: TaskSandboxManager;
  /**
   * Whether a project's VCS is a fake (no real GitHub behind it). Fake VCS projects may start
   * standalone previews without a connected installation and without the branch existing.
   * Defaults to `defaultIsFakeVcs`.
   */
  isFakeVcs?: (runtime: ProjectRuntime, vcsToken: string) => boolean;
}

/** Fake VCS when the project registry built the runtime in fakes mode. */
export function defaultIsFakeVcs(runtime: ProjectRuntime, _vcsToken: string): boolean {
  return runtime.vcsIsFake;
}

/**
 * Facade over previews. Public methods keep their historical names and signatures and delegate to the
 * collaborators in this directory, which share one `PreviewContext` (and its single in-memory state).
 */
export class PreviewService {
  readonly deps: Deps;
  readonly hostConfig: PreviewHostConfig;
  readonly controlPlanePublicUrl: string;
  private readonly maxConcurrentPreviewsPerOrg: number;
  /** The shared map from `PreviewState`, not a copy; tests reach in to simulate a control-plane restart. */
  private readonly activeRunSpecs: Map<string, RunSpec>;
  private readonly ctx: PreviewContext;
  private readonly readModel: PreviewReadModel;
  private readonly hostResolver: PreviewHostResolver;
  private readonly runSpecs: PreviewRunSpecs;
  private readonly launcher: PreviewLauncher;
  private readonly callbacks: PreviewWorkerCallbacks;
  private readonly logs: PreviewLogs;
  private readonly lifecycle: PreviewLifecycle;
  private readonly promotion: PreviewPromotion;
  private readonly sessions: PreviewSessions;
  private readonly reconciler: PreviewReconciler;

  constructor(deps: Deps, options: PreviewServiceOptions = {}) {
    this.deps = deps;
    this.hostConfig = options.hostConfig ?? resolvePreviewHostConfig(env);
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? env.CONTROL_PLANE_URL).replace(/\/+$/, "");
    const maxConcurrentPreviews = options.maxConcurrentPreviews ?? env.MAX_CONCURRENT_PREVIEWS;
    this.maxConcurrentPreviewsPerOrg = Math.max(
      1,
      Math.floor(options.maxConcurrentPreviewsPerOrg ?? Math.ceil(maxConcurrentPreviews / 2)),
    );

    const ctx = new PreviewContext({
      deps,
      hostConfig: this.hostConfig,
      hosts: new PreviewHostCache(
        Math.max(1, Math.floor(options.hostCacheMaxEntries ?? DEFAULT_HOST_CACHE_MAX_ENTRIES)),
      ),
      reconcileGraceMs:
        options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000,
      maxPreviewTotalLifetimeMs:
        Math.max(1, options.maxPreviewTotalLifetimeMinutes ?? DEFAULT_MAX_PREVIEW_TOTAL_LIFETIME_MINUTES) * 60_000,
      sandboxManager: options.sandboxManager,
      isFakeVcs: options.isFakeVcs ?? defaultIsFakeVcs,
      signingKey: derivePreviewSigningKey(deps.runTokenSecret),
    });
    this.ctx = ctx;
    this.activeRunSpecs = ctx.state.activeRunSpecs;
    this.readModel = new PreviewReadModel(ctx);
    this.hostResolver = new PreviewHostResolver(ctx);
    this.runSpecs = new PreviewRunSpecs(ctx);
    this.callbacks = new PreviewWorkerCallbacks(ctx);
    this.sessions = new PreviewSessions(ctx);
    this.logs = new PreviewLogs(ctx, this.readModel);
    this.promotion = new PreviewPromotion(ctx, this.readModel);
    this.lifecycle = new PreviewLifecycle(ctx, this.readModel, this.logs);
    this.reconciler = new PreviewReconciler(ctx, this.lifecycle);
    const allocator = new PreviewAllocator(ctx, {
      maxConcurrentPreviews,
      maxConcurrentPreviewsPerOrg: this.maxConcurrentPreviewsPerOrg,
    });
    this.launcher = new PreviewLauncher(ctx, allocator, this.promotion);
  }

  /** Number of entries currently held by the host-resolution cache (for tests and diagnostics). */
  get hostCacheSize(): number {
    return this.ctx.hosts.size;
  }

  toDto(row: TaskPreviewRow, previewSlug?: string | null): TaskPreviewDto {
    return this.ctx.toDto(row, previewSlug);
  }

  toDtoAsync(row: TaskPreviewRow, previewSlug?: string | null): Promise<TaskPreviewDto> {
    return this.ctx.toDtoAsync(row, previewSlug);
  }

  getById(orgId: string, previewId: string): Promise<TaskPreviewDto | null> {
    return this.readModel.getById(orgId, previewId);
  }

  getLatestForTask(orgId: string, taskId: string): Promise<TaskPreviewDto | null> {
    return this.readModel.getLatestForTask(orgId, taskId);
  }

  getLatestStandaloneForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<TaskPreviewDto | null> {
    return this.readModel.getLatestStandaloneForProject(orgId, projectIdOrSlug, branchName);
  }

  listStandaloneForProject(
    orgId: string,
    projectIdOrSlug: string,
    limit = 20,
  ): Promise<TaskPreviewDto[]> {
    return this.readModel.listStandaloneForProject(orgId, projectIdOrSlug, limit);
  }

  resolvePreviewHost(hostSlug: string): Promise<ResolvedPreviewTarget | null> {
    return this.hostResolver.resolvePreviewHost(hostSlug);
  }

  isPreviewRun(runId: string): Promise<boolean> {
    return this.readModel.isPreviewRun(runId);
  }

  startPreview(orgId: string, taskId: string, opts: { ttlMinutes?: number } = {}): Promise<TaskPreviewDto> {
    return this.launcher.startPreview(orgId, taskId, opts);
  }

  startProjectPreview(
    orgId: string,
    projectIdOrSlug: string,
    opts: StartProjectPreviewInput = {},
  ): Promise<TaskPreviewDto> {
    return this.launcher.startProjectPreview(orgId, projectIdOrSlug, opts);
  }

  getRunSpecForPreview(previewId: string): Promise<RunSpec | null> {
    return this.runSpecs.getRunSpecForPreview(previewId);
  }

  onPreviewReady(
    previewId: string,
    payload: { targetPort: number; bridgePort: number },
  ): Promise<void> {
    return this.callbacks.onPreviewReady(previewId, payload);
  }

  onPreviewLogs(previewId: string, batch: WorkerLogBatch): Promise<void> {
    return this.logs.onPreviewLogs(previewId, batch);
  }

  getBufferedServiceLogs(previewId: string): PreviewLogLine[] {
    return this.logs.getBufferedServiceLogs(previewId);
  }

  subscribeServiceLogs(
    previewId: string,
    onLine: (line: PreviewLogLine) => void,
    onEnd: () => void,
  ): () => void {
    return this.logs.subscribeServiceLogs(previewId, onLine, onEnd);
  }

  dropLogsForTask(taskId: string): void {
    return this.logs.dropLogsForTask(taskId);
  }

  dropLogsForProject(projectId: string): void {
    return this.logs.dropLogsForProject(projectId);
  }

  getPreviewLogsContext(
    orgId: string,
    taskId: string,
  ): Promise<PreviewLogsContext> {
    return this.logs.getPreviewLogsContext(orgId, taskId);
  }

  getPreviewLogsContextById(
    orgId: string,
    previewId: string,
  ): Promise<PreviewLogsContext> {
    return this.logs.getPreviewLogsContextById(orgId, previewId);
  }

  getProjectPreviewLogsContext(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<PreviewLogsContext> {
    return this.logs.getProjectPreviewLogsContext(orgId, projectIdOrSlug, branchName);
  }

  onPreviewComplete(previewId: string, payload: WorkerCompletePayload): Promise<void> {
    return this.callbacks.onPreviewComplete(previewId, payload);
  }

  getPreviewControl(previewId: string): Promise<WorkerControlResponse | null> {
    return this.callbacks.getPreviewControl(previewId);
  }

  stopPreview(orgId: string, taskId: string, reason = "Stopped by operator"): Promise<TaskPreviewDto | null> {
    return this.lifecycle.stopPreview(orgId, taskId, reason);
  }

  stopPreviewById(orgId: string, previewId: string, reason = "Stopped by operator"): Promise<TaskPreviewDto> {
    return this.lifecycle.stopPreviewById(orgId, previewId, reason);
  }

  stopStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
    reason = "Stopped by operator",
  ): Promise<TaskPreviewDto | null> {
    return this.lifecycle.stopStandalonePreviewForProject(orgId, projectIdOrSlug, branchName, reason);
  }

  stopAllForProject(orgId: string, projectId: string, reason = "Project deleted"): Promise<void> {
    return this.lifecycle.stopAllForProject(orgId, projectId, reason);
  }

  extendPreview(orgId: string, taskId: string, minutes = 30): Promise<TaskPreviewDto> {
    return this.lifecycle.extendPreview(orgId, taskId, minutes);
  }

  extendPreviewById(orgId: string, previewId: string, minutes = 30): Promise<TaskPreviewDto> {
    return this.lifecycle.extendPreviewById(orgId, previewId, minutes);
  }

  extendStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    minutes = 30,
    branchName?: string,
  ): Promise<TaskPreviewDto> {
    return this.lifecycle.extendStandalonePreviewForProject(orgId, projectIdOrSlug, minutes, branchName);
  }

  promotePreview(orgId: string, taskId: string): Promise<TaskPreviewDto> {
    return this.promotion.promotePreview(orgId, taskId);
  }

  promotePreviewById(orgId: string, previewId: string): Promise<TaskPreviewDto> {
    return this.promotion.promotePreviewById(orgId, previewId);
  }

  promoteStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<TaskPreviewDto> {
    return this.promotion.promoteStandalonePreviewForProject(orgId, projectIdOrSlug, branchName);
  }

  demotePreview(
    orgId: string,
    taskId: string,
    reason = "Unpinned by operator",
  ): Promise<TaskPreviewDto | null> {
    return this.promotion.demotePreview(orgId, taskId, reason);
  }

  demotePreviewById(
    orgId: string,
    previewId: string,
    reason = "Unpinned by operator",
  ): Promise<TaskPreviewDto> {
    return this.promotion.demotePreviewById(orgId, previewId, reason);
  }

  getProjectMainPreview(orgId: string, projectIdOrSlug: string): Promise<ProjectMainPreview> {
    return this.readModel.getProjectMainPreview(orgId, projectIdOrSlug);
  }

  demoteProjectMainPreview(orgId: string, projectIdOrSlug: string): Promise<ProjectMainPreview> {
    return this.promotion.demoteProjectMainPreview(orgId, projectIdOrSlug);
  }

  createOpenSession(
    orgId: string,
    taskId: string,
    target: "task" | "main" = "task",
  ): Promise<PreviewSessionResponse> {
    return this.sessions.createOpenSession(orgId, taskId, target);
  }

  createOpenSessionById(
    orgId: string,
    previewId: string,
    target: "task" | "main" = "task",
  ): Promise<PreviewSessionResponse> {
    return this.sessions.createOpenSessionById(orgId, previewId, target);
  }

  createStandaloneOpenSessionForProject(
    orgId: string,
    projectIdOrSlug: string,
    target: "task" | "main" = "task",
    branchName?: string,
  ): Promise<PreviewSessionResponse> {
    return this.sessions.createStandaloneOpenSessionForProject(orgId, projectIdOrSlug, target, branchName);
  }

  createProjectMainOpenSession(orgId: string, projectIdOrSlug: string): Promise<PreviewSessionResponse> {
    return this.sessions.createProjectMainOpenSession(orgId, projectIdOrSlug);
  }

  reconcilePreviews(): Promise<void> {
    return this.reconciler.reconcilePreviews();
  }
}

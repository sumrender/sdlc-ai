import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
  MAX_PREVIEW_TTL_MINUTES,
  PREVIEW_BRIDGE_PORT,
  redactSecrets,
  RunSpecSchema,
  type PreviewLogLine,
  type PreviewSessionResponse,
  type ProjectMainPreview,
  type RunSpec,
  type TaskPreviewDto,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import {
  agentRuns,
  projects,
  taskPreviews,
  tasks,
  type TaskPreviewRow,
} from "../db/schema.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import type { TaskSandboxManager } from "../execution/sandbox-manager.js";
import type { Deps } from "../pipeline/deps.js";
import { acquireTaskLock, isUuid, parseSnapshotConfig, requireProject, requireTask } from "../pipeline/tasks.js";
import { buildPreviewResolvedSecrets } from "../pipeline/workflow.js";
import type { PreviewEndpoint } from "../ports.js";
import type { ResolvedPreviewTarget } from "./proxy.js";
import {
  buildPreviewOrigin,
  buildPreviewUrl,
  derivePreviewSigningKey,
  isValidPreviewHostSlug,
  PREVIEW_AUTH_CALLBACK_PATH,
  PREVIEW_TASK_SLUG_RE,
  resolvePreviewHostConfig,
  signPreviewTicket,
  type PreviewHostConfig,
} from "./tokens.js";

const SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SLUG_CACHE_TTL_MS = 2_000;
const STARTUP_TIMEOUT_MS = 10 * 60_000;
const MAX_PREVIEW_LOG_LINES = 1_000;
const MAX_PREVIEW_LOG_BUFFERS = 20;

function generatePreviewSlug(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += SLUG_ALPHABET[bytes[i]! % SLUG_ALPHABET.length];
  }
  return out;
}

export interface PreviewServiceOptions {
  maxConcurrentPreviews?: number;
  hostConfig?: PreviewHostConfig;
  controlPlanePublicUrl?: string;
  reconcileGraceMs?: number;
  sandboxManager?: TaskSandboxManager;
}

export function toTaskPreviewDto(
  row: TaskPreviewRow,
  hostConfig: PreviewHostConfig,
  projectSlug?: string | null,
): TaskPreviewDto {
  const mainUrl =
    projectSlug && isValidPreviewHostSlug(projectSlug, hostConfig.hostPrefix)
      ? buildPreviewUrl(projectSlug, row.exposePath, hostConfig)
      : null;

  return {
    id: row.id,
    taskId: row.taskId,
    projectId: row.projectId,
    slug: row.slug,
    status: row.status,
    branchName: row.branchName,
    commitSha: row.commitSha,
    url: buildPreviewUrl(row.slug, row.exposePath, hostConfig),
    isMain: row.isMain,
    promotedAt: row.promotedAt ? row.promotedAt.toISOString() : null,
    mainUrl,
    targetPort: row.targetPort,
    exposePath: row.exposePath,
    rewriteHost: row.rewriteHost,
    ttlMinutes: row.ttlMinutes,
    expiresAt: row.expiresAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    stoppedAt: row.stoppedAt ? row.stoppedAt.toISOString() : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PreviewService {
  readonly deps: Deps;
  readonly hostConfig: PreviewHostConfig;
  readonly controlPlanePublicUrl: string;
  private readonly maxConcurrentPreviews: number;
  private readonly reconcileGraceMs: number;
  private readonly sandboxManager?: TaskSandboxManager;
  private readonly signingKey: Buffer;
  private readonly activeRunSpecs = new Map<string, RunSpec>();
  private readonly metaCache = new Map<string, { taskId: string; projectId: string; projectSlug?: string }>();
  private readonly hostCache = new Map<string, { target: ResolvedPreviewTarget | null; expiresAtMs: number }>();
  private readonly serviceLogs = new Map<string, { taskId: string; lines: PreviewLogLine[] }>();
  private readonly logEmitter = new EventEmitter();

  constructor(deps: Deps, options: PreviewServiceOptions = {}) {
    this.deps = deps;
    this.logEmitter.setMaxListeners(0);
    this.hostConfig = options.hostConfig ?? resolvePreviewHostConfig(env);
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? env.CONTROL_PLANE_URL).replace(/\/+$/, "");
    this.maxConcurrentPreviews = options.maxConcurrentPreviews ?? env.MAX_CONCURRENT_PREVIEWS;
    this.reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000;
    this.sandboxManager = options.sandboxManager;
    this.signingKey = derivePreviewSigningKey(deps.runTokenSecret);
  }

  private invalidateHostKeys(...keys: Array<string | null | undefined>): void {
    for (const key of keys) {
      if (key) {
        this.hostCache.delete(key.trim().toLowerCase());
      }
    }
  }

  private async resolveProjectSlug(projectId: string): Promise<string | null> {
    for (const meta of this.metaCache.values()) {
      if (meta.projectId === projectId && meta.projectSlug) {
        return meta.projectSlug;
      }
    }
    try {
      const runtime = await this.deps.registry.forProject(projectId);
      return runtime.project.slug;
    } catch {
      const [row] = await this.deps.db
        .select({ slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      return row?.slug ?? null;
    }
  }

  private async invalidatePreviewAndProject(
    row: { slug: string; projectId: string },
    projectSlug?: string | null,
  ): Promise<void> {
    const resolvedSlug = projectSlug ?? (await this.resolveProjectSlug(row.projectId));
    this.invalidateHostKeys(row.slug, resolvedSlug);
  }

  toDto(row: TaskPreviewRow, projectSlug?: string | null): TaskPreviewDto {
    return toTaskPreviewDto(row, this.hostConfig, projectSlug);
  }

  async toDtoAsync(row: TaskPreviewRow, projectSlug?: string | null): Promise<TaskPreviewDto> {
    const slug = projectSlug ?? (await this.resolveProjectSlug(row.projectId));
    return toTaskPreviewDto(row, this.hostConfig, slug);
  }

  async getLatestForTask(taskId: string): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) return null;
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.taskId, taskId))
      .orderBy(desc(taskPreviews.createdAt))
      .limit(1);
    return row ? this.toDtoAsync(row) : null;
  }

  async resolvePreviewHost(hostSlug: string): Promise<ResolvedPreviewTarget | null> {
    const clean = hostSlug.trim().toLowerCase();
    if (!clean) return null;

    const cached = this.hostCache.get(clean);
    const now = Date.now();
    if (cached && cached.expiresAtMs > now) {
      return cached.target;
    }

    const [proj] = await this.deps.db
      .select({ id: projects.id, slug: projects.slug, name: projects.name })
      .from(projects)
      .where(eq(projects.slug, clean))
      .limit(1);

    let resolved: ResolvedPreviewTarget | null = null;
    if (proj) {
      const [mainRow] = await this.deps.db
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.projectId, proj.id), eq(taskPreviews.isMain, true)))
        .orderBy(desc(taskPreviews.promotedAt), desc(taskPreviews.createdAt))
        .limit(1);

      resolved = {
        kind: "project_main",
        hostSlug: proj.slug,
        project: proj,
        preview: mainRow ?? null,
      };
    } else if (PREVIEW_TASK_SLUG_RE.test(clean)) {
      const [row] = await this.deps.db
        .select()
        .from(taskPreviews)
        .where(eq(taskPreviews.slug, clean))
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);

      resolved = row ? { kind: "task", hostSlug: row.slug, preview: row } : null;
    }

    this.hostCache.set(clean, { target: resolved, expiresAtMs: now + SLUG_CACHE_TTL_MS });
    return resolved;
  }

  async isPreviewRun(runId: string): Promise<boolean> {
    if (this.activeRunSpecs.has(runId)) return true;
    if (!isUuid(runId)) return false;
    const [row] = await this.deps.db
      .select({ id: taskPreviews.id })
      .from(taskPreviews)
      .where(eq(taskPreviews.id, runId))
      .limit(1);
    return Boolean(row);
  }

  async startPreview(taskId: string, opts: { ttlMinutes?: number } = {}): Promise<TaskPreviewDto> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    if (!task.branchName) {
      throw new HttpError(409, "Task does not have a feature branch yet. Complete Development first.");
    }

    const runtime = await this.deps.registry.forProject(task.projectId);
    const baseConfig = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const previewCfg = baseConfig.preview ?? runtime.config.preview;
    if (!previewCfg || !previewCfg.enabled) {
      throw new HttpError(400, "Project config does not have an enabled preview configuration.");
    }
    const config = baseConfig.preview ? baseConfig : { ...baseConfig, preview: previewCfg };

    const ttlMinutes = opts.ttlMinutes ?? previewCfg.ttlMinutes;

    const [latestDev] = await this.deps.db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, taskId), eq(agentRuns.agent, "DEVELOPER"), eq(agentRuns.status, "COMPLETED")))
      .orderBy(desc(agentRuns.createdAt))
      .limit(1);

    let headSha: string | undefined;
    if (latestDev) {
      const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
      if (token) {
        const fetched = await runtime.vcs
          .getBranchHeadSha({ owner: runtime.project.owner, repo: runtime.project.repo, branch: task.branchName }, token)
          .catch(() => null);
        if (fetched) headSha = fetched;
      }
    }

    const txResult = await this.deps.db.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [existing] = await tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.taskId, taskId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);

      if (existing) {
        return { kind: "existing" as const, row: existing };
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(taskPreviews)
        .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"]));

      const activeCount = countRow?.count ?? 0;
      if (activeCount >= this.maxConcurrentPreviews) {
        throw new HttpError(
          409,
          `Maximum concurrent previews (${this.maxConcurrentPreviews}) reached. Stop another preview first.`,
          MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
        );
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);

      let slug = "";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = generatePreviewSlug();
        const [projClash] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.slug, candidate))
          .limit(1);
        if (projClash) continue;
        const [prevClash] = await tx
          .select({ id: taskPreviews.id })
          .from(taskPreviews)
          .where(eq(taskPreviews.slug, candidate))
          .limit(1);
        if (!prevClash) {
          slug = candidate;
          break;
        }
      }
      if (!slug) {
        throw new HttpError(500, "Failed to allocate a unique preview slug.");
      }

      const [inserted] = await tx
        .insert(taskPreviews)
        .values({
          taskId,
          projectId: task.projectId,
          slug,
          status: "STARTING",
          branchName: task.branchName!,
          commitSha: headSha ?? null,
          targetPort: previewCfg.expose.port,
          exposePath: previewCfg.expose.path,
          rewriteHost: previewCfg.expose.rewriteHost,
          ttlMinutes,
          expiresAt,
          startedAt: now,
        })
        .returning();

      return { kind: "created" as const, row: inserted! };
    });

    if (txResult.kind === "existing") {
      return this.toDto(txResult.row, runtime.project.slug);
    }

    const created = txResult.row;
    await this.invalidatePreviewAndProject(created, runtime.project.slug);
    this.metaCache.set(created.id, {
      taskId: created.taskId,
      projectId: created.projectId,
      projectSlug: runtime.project.slug,
    });

    const base = this.deps.workerControlPlaneUrl;
    const owner = runtime.project.owner;
    const repo = runtime.project.repo;
    const resolvedSecrets = buildPreviewResolvedSecrets(config, runtime.secrets);

    const spec = RunSpecSchema.parse({
      runId: created.id,
      runKind: "PREVIEW",
      taskId: task.id,
      projectId: task.projectId,
      stageId: "preview",
      stageKind: "HUMAN_REVIEW",
      stageVisit: task.stageVisit,
      attempt: 1,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.project.defaultBranch,
        branchName: created.branchName,
        ...(created.commitSha ? { headSha: created.commitSha } : {}),
      },
      task: {
        title: task.title,
        description: task.description,
        plan: task.plan,
        pendingFeedback: task.pendingFeedback,
        pullRequestNumber: task.pullRequestNumber,
        pullRequestUrl: task.pullRequestUrl,
      },
      config,
      gitProxyUrl: `${base}/internal/proxy/git/${task.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      artifactUploadUrl: `${base}/internal/runs/${created.id}/artifacts`,
      logUrl: `${base}/internal/runs/${created.id}/logs`,
      completeUrl: `${base}/internal/runs/${created.id}/complete`,
      controlUrl: `${base}/internal/runs/${created.id}/control`,
      stateUrl: `${base}/internal/runs/${created.id}/state`,
      previewReadyUrl: `${base}/internal/runs/${created.id}/preview-ready`,
      agentPrompt: null,
      resolvedSecrets,
      componentIds: config.components.map((c) => c.id),
      commandGateCommands: [],
      verifyComponentId: null,
      reviewerId: null,
      model: null,
      timeoutSec: ttlMinutes * 60,
    });

    this.activeRunSpecs.set(created.id, spec);

    const runToken = mintRunTokenForStage(
      {
        runId: created.id,
        taskId: task.id,
        projectId: task.projectId,
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        runKind: "PREVIEW",
        allowedBranch: created.branchName,
        ttlSec: ttlMinutes * 60 + 300,
      },
      this.deps.runTokenSecret,
    );

    try {
      const runSpecUrl = `${base}/internal/runs/${created.id}/spec`;
      let finalRow: TaskPreviewRow;
      if (this.sandboxManager?.isEnabled()) {
        const sandbox = await this.sandboxManager.ensureSandbox(task, runtime, config, created.commitSha ?? null);
        const [updated] = await this.deps.db
          .update(taskPreviews)
          .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
          .where(eq(taskPreviews.id, created.id))
          .returning();
        await this.sandboxManager.dispatchRun(sandbox, {
          runId: created.id,
          runSpecUrl,
          runToken,
        });
        finalRow = updated ?? { ...created, executionRef: sandbox.executionRef, sandboxId: sandbox.id };
      } else {
        const handle = await this.deps.executionPlane.launch({
          runId: created.id,
          taskId: task.id,
          projectId: task.projectId,
          projectSlug: runtime.project.slug,
          stageId: "preview",
          stageKind: "HUMAN_REVIEW",
          image: config.runtime.image,
          resources: config.runtime.resources,
          sidecars: config.runtime.sidecars,
          env: config.runtime.env,
          resolvedSecrets,
          runSpecUrl,
          runToken,
          publishPort: PREVIEW_BRIDGE_PORT,
        });

        const [updated] = await this.deps.db
          .update(taskPreviews)
          .set({ executionRef: handle.executionRef })
          .where(eq(taskPreviews.id, created.id))
          .returning();

        finalRow = updated ?? created;
      }
      await this.invalidatePreviewAndProject(finalRow, runtime.project.slug);

      await this.deps.bus.emit(
        task.id,
        "PREVIEW_STARTED",
        {
          previewId: finalRow.id,
          slug: finalRow.slug,
          branchName: finalRow.branchName,
          ttlMinutes: finalRow.ttlMinutes,
        },
        task.projectId,
      );

      return this.toDto(finalRow, runtime.project.slug);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activeRunSpecs.delete(created.id);
      await this.invalidatePreviewAndProject(created, runtime.project.slug).catch(() => undefined);
      await this.deps.db
        .update(taskPreviews)
        .set({
          status: "FAILED",
          isMain: false,
          stoppedAt: new Date(),
          error: `Failed to launch preview: ${msg}`,
        })
        .where(eq(taskPreviews.id, created.id))
        .catch(() => undefined);

      await this.deps.bus
        .emit(
          task.id,
          "PREVIEW_FAILED",
          { previewId: created.id, slug: created.slug, error: msg },
          task.projectId,
        )
        .catch(() => undefined);

      throw err;
    }
  }

  async getRunSpecForPreview(previewId: string): Promise<RunSpec | null> {
    const cached = this.activeRunSpecs.get(previewId);
    if (cached) return cached;
    if (!isUuid(previewId)) return null;

    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.id, previewId))
      .limit(1);
    if (!row) return null;

    const [task] = await this.deps.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .limit(1);
    if (!task) return null;

    const runtime = await this.deps.registry.forProject(task.projectId);
    const baseConfig = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const previewCfg = baseConfig.preview ?? runtime.config.preview;
    if (!previewCfg) return null;
    const config = baseConfig.preview ? baseConfig : { ...baseConfig, preview: previewCfg };

    const base = this.deps.workerControlPlaneUrl;
    const owner = runtime.project.owner;
    const repo = runtime.project.repo;
    const remainingSec = Math.max(60, Math.ceil((row.expiresAt.getTime() - Date.now()) / 1000));

    const spec = RunSpecSchema.parse({
      runId: row.id,
      runKind: "PREVIEW",
      taskId: task.id,
      projectId: task.projectId,
      stageId: "preview",
      stageKind: "HUMAN_REVIEW",
      stageVisit: task.stageVisit,
      attempt: 1,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.project.defaultBranch,
        branchName: row.branchName,
        ...(row.commitSha ? { headSha: row.commitSha } : {}),
      },
      task: {
        title: task.title,
        description: task.description,
        plan: task.plan,
        pendingFeedback: task.pendingFeedback,
        pullRequestNumber: task.pullRequestNumber,
        pullRequestUrl: task.pullRequestUrl,
      },
      config,
      gitProxyUrl: `${base}/internal/proxy/git/${task.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      artifactUploadUrl: `${base}/internal/runs/${row.id}/artifacts`,
      logUrl: `${base}/internal/runs/${row.id}/logs`,
      completeUrl: `${base}/internal/runs/${row.id}/complete`,
      controlUrl: `${base}/internal/runs/${row.id}/control`,
      stateUrl: `${base}/internal/runs/${row.id}/state`,
      previewReadyUrl: `${base}/internal/runs/${row.id}/preview-ready`,
      agentPrompt: null,
      resolvedSecrets: buildPreviewResolvedSecrets(config, runtime.secrets),
      componentIds: config.components.map((c) => c.id),
      commandGateCommands: [],
      verifyComponentId: null,
      reviewerId: null,
      model: null,
      timeoutSec: remainingSec,
    });

    if (row.status === "STARTING" || row.status === "RUNNING") {
      this.activeRunSpecs.set(row.id, spec);
      this.metaCache.set(row.id, {
        taskId: row.taskId,
        projectId: row.projectId,
        projectSlug: runtime.project.slug,
      });
    }
    return spec;
  }

  private async resolveEndpointWithRetry(
    executionRef: string,
    bridgePort: number,
  ): Promise<PreviewEndpoint | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const endpoint = await this.deps.executionPlane
        .resolvePreviewEndpoint(executionRef, bridgePort)
        .catch(() => null);
      if (endpoint) return endpoint;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return null;
  }

  async onPreviewReady(
    previewId: string,
    payload: { targetPort: number; bridgePort: number },
  ): Promise<void> {
    if (!isUuid(previewId)) return;
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.id, previewId))
      .limit(1);

    if (!row || row.status === "STOPPED" || row.status === "FAILED" || row.status === "STOPPING") {
      return;
    }

    const upstream = row.executionRef
      ? await this.resolveEndpointWithRetry(row.executionRef, payload.bridgePort)
      : null;

    if (!upstream) {
      const errorMsg = "Could not resolve private endpoint for running preview container";
      const [failed] = await this.deps.db
        .update(taskPreviews)
        .set({ status: "FAILED", isMain: false, stoppedAt: new Date(), error: errorMsg })
        .where(eq(taskPreviews.id, previewId))
        .returning();
      await this.invalidatePreviewAndProject(row);
      this.activeRunSpecs.delete(previewId);
      if (row.sandboxId && this.sandboxManager) {
        await this.sandboxManager
          .sendRunControl(row.sandboxId, {
            type: "RUN_CONTROL",
            runId: previewId,
            kind: "CANCEL",
            message: errorMsg,
          })
          .catch(() => undefined);
        await this.sandboxManager.onRunCompleted(row.sandboxId, previewId).catch(() => undefined);
      } else if (row.executionRef) {
        await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }
      if (failed) {
        await this.deps.bus.emit(
          failed.taskId,
          "PREVIEW_FAILED",
          { previewId: failed.id, slug: failed.slug, error: errorMsg },
          failed.projectId,
        );
      }
      return;
    }

    const [updated] = await this.deps.db
      .update(taskPreviews)
      .set({
        status: "RUNNING",
        upstreamHost: upstream.host,
        upstreamPort: upstream.port,
        targetPort: payload.targetPort,
        readyAt: new Date(),
      })
      .where(and(eq(taskPreviews.id, previewId), inArray(taskPreviews.status, ["STARTING", "RUNNING"])))
      .returning();

    if (!updated) return;
    await this.invalidatePreviewAndProject(updated);
    await this.deps.bus.emit(
      updated.taskId,
      "PREVIEW_READY",
      {
        previewId: updated.id,
        slug: updated.slug,
        url: buildPreviewUrl(updated.slug, updated.exposePath, this.hostConfig),
      },
      updated.projectId,
    );
  }

  async onPreviewLogs(previewId: string, batch: WorkerLogBatch): Promise<void> {
    const serviceEntries = batch.entries.filter(
      (entry): entry is typeof entry & { source: string } =>
        typeof entry.source === "string" && entry.source.length > 0,
    );
    if (serviceEntries.length === 0) return;

    let meta = this.metaCache.get(previewId);
    if (!meta) {
      if (!isUuid(previewId)) return;
      const [row] = await this.deps.db
        .select({ taskId: taskPreviews.taskId, projectId: taskPreviews.projectId })
        .from(taskPreviews)
        .where(eq(taskPreviews.id, previewId))
        .limit(1);
      if (!row) return;
      meta = row;
      this.metaCache.set(previewId, meta);
    }

    const runtime = await this.deps.registry.forProject(meta.projectId).catch(() => null);
    const activeSpec = this.activeRunSpecs.get(previewId);
    const secretValues = [
      ...(runtime ? Object.values(runtime.secrets) : []),
      ...(activeSpec ? Object.values(activeSpec.resolvedSecrets) : []),
    ];

    let buf = this.serviceLogs.get(previewId);
    if (!buf) {
      if (this.serviceLogs.size >= MAX_PREVIEW_LOG_BUFFERS) {
        let evictKey: string | undefined;
        for (const key of this.serviceLogs.keys()) {
          if (!this.activeRunSpecs.has(key)) {
            evictKey = key;
            break;
          }
        }
        evictKey ??= this.serviceLogs.keys().next().value;
        if (evictKey !== undefined) {
          this.serviceLogs.delete(evictKey);
        }
      }
      buf = { taskId: meta.taskId, lines: [] };
      this.serviceLogs.set(previewId, buf);
    }

    for (const entry of serviceEntries) {
      const safeLine = redactSecrets(entry.line, secretValues);
      const safeService = redactSecrets(entry.source, secretValues);
      const logLine: PreviewLogLine = {
        service: safeService,
        stream: entry.stream === "stderr" ? "stderr" : "stdout",
        line: safeLine,
        at: entry.at,
      };
      buf.lines.push(logLine);
      if (buf.lines.length > MAX_PREVIEW_LOG_LINES) {
        buf.lines.splice(0, buf.lines.length - MAX_PREVIEW_LOG_LINES);
      }
      this.logEmitter.emit(`log:${previewId}`, logLine);
    }
  }

  getBufferedServiceLogs(previewId: string): PreviewLogLine[] {
    return [...(this.serviceLogs.get(previewId)?.lines ?? [])];
  }

  subscribeServiceLogs(
    previewId: string,
    onLine: (line: PreviewLogLine) => void,
    onEnd: () => void,
  ): () => void {
    const logEvent = `log:${previewId}`;
    const endEvent = `end:${previewId}`;
    this.logEmitter.on(logEvent, onLine);
    this.logEmitter.on(endEvent, onEnd);
    return () => {
      this.logEmitter.off(logEvent, onLine);
      this.logEmitter.off(endEvent, onEnd);
    };
  }

  dropLogsForTask(taskId: string): void {
    for (const [previewId, entry] of this.serviceLogs.entries()) {
      if (entry.taskId === taskId) {
        this.serviceLogs.delete(previewId);
      }
    }
  }

  async getPreviewLogsContext(taskId: string): Promise<{
    preview: TaskPreviewRow | null;
    services: string[];
    sidecars: string[];
    secretValues: string[];
  }> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.taskId, task.id))
      .orderBy(desc(taskPreviews.createdAt))
      .limit(1);

    const runtime = await this.deps.registry.forProject(task.projectId).catch(() => null);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime?.config ?? null;
    const previewCfg = config?.preview ?? runtime?.config.preview ?? null;
    const services = previewCfg?.processes.map((p) => p.name) ?? [];
    const sidecars = config?.runtime.sidecars.map((s) => s.name) ?? [];
    const activeSpec = row ? this.activeRunSpecs.get(row.id) : undefined;
    const secretValues = [
      ...(runtime ? Object.values(runtime.secrets) : []),
      ...(activeSpec ? Object.values(activeSpec.resolvedSecrets) : []),
    ];

    return {
      preview: row ?? null,
      services,
      sidecars,
      secretValues,
    };
  }

  async onPreviewComplete(previewId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(previewId)) return;
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.id, previewId))
      .limit(1);

    if (!row || row.status === "STOPPED" || row.status === "FAILED") {
      this.activeRunSpecs.delete(previewId);
      return;
    }

    const isStopped = payload.status === "CANCELLED" || row.status === "STOPPING";
    const nextStatus = isStopped ? ("STOPPED" as const) : ("FAILED" as const);
    const errorMsg = nextStatus === "FAILED" ? (payload.error ?? "Preview server exited unexpectedly") : row.error;

    const [updated] = await this.deps.db
      .update(taskPreviews)
      .set({
        status: nextStatus,
        isMain: false,
        stoppedAt: new Date(),
        error: errorMsg,
      })
      .where(eq(taskPreviews.id, previewId))
      .returning();

    this.activeRunSpecs.delete(previewId);
    await this.invalidatePreviewAndProject(row);
    this.metaCache.delete(previewId);
    this.logEmitter.emit(`end:${previewId}`);

    if (row.sandboxId && this.sandboxManager) {
      await this.sandboxManager.onRunCompleted(row.sandboxId, previewId).catch(() => undefined);
    }

    if (!updated) return;
    await this.deps.bus.emit(
      updated.taskId,
      nextStatus === "STOPPED" ? "PREVIEW_STOPPED" : "PREVIEW_FAILED",
      nextStatus === "STOPPED"
        ? { previewId: updated.id, slug: updated.slug, reason: errorMsg ?? "Stopped" }
        : { previewId: updated.id, slug: updated.slug, error: errorMsg },
      updated.projectId,
    );
  }

  async getPreviewControl(previewId: string): Promise<WorkerControlResponse | null> {
    if (!isUuid(previewId)) return null;
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(eq(taskPreviews.id, previewId))
      .limit(1);
    if (!row) return null;

    if (
      row.status === "STOPPING" ||
      row.status === "STOPPED" ||
      row.status === "FAILED" ||
      row.expiresAt.getTime() <= Date.now()
    ) {
      return { controlState: "CANCEL_REQUESTED", commands: [] };
    }
    return { controlState: "RUNNING", commands: [] };
  }

  private async stopPreviewRow(row: TaskPreviewRow, reason: string): Promise<TaskPreviewRow> {
    const [updated] = await this.deps.db
      .update(taskPreviews)
      .set({
        status: "STOPPED",
        isMain: false,
        stoppedAt: new Date(),
        error: reason === "Stopped by operator" ? null : reason,
      })
      .where(and(eq(taskPreviews.id, row.id), inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"])))
      .returning();

    this.activeRunSpecs.delete(row.id);
    await this.invalidatePreviewAndProject(row);
    this.metaCache.delete(row.id);
    this.logEmitter.emit(`end:${row.id}`);

    if (row.sandboxId && this.sandboxManager) {
      await this.sandboxManager
        .sendRunControl(row.sandboxId, {
          type: "RUN_CONTROL",
          runId: row.id,
          kind: "CANCEL",
          message: reason,
        })
        .catch(() => undefined);
      await this.sandboxManager.onRunCompleted(row.sandboxId, row.id).catch(() => undefined);
      const [taskRow] = await this.deps.db
        .select({ stageKind: tasks.stageKind })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .limit(1);
      if (taskRow?.stageKind === "DONE") {
        await this.sandboxManager
          .stopSandboxForTask(row.taskId, reason, { saveHandoff: false })
          .catch(() => undefined);
      }
    } else if (row.executionRef) {
      await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
    }

    if (updated) {
      await this.deps.bus.emit(
        updated.taskId,
        "PREVIEW_STOPPED",
        { previewId: updated.id, slug: updated.slug, reason },
        updated.projectId,
      );
      return updated;
    }
    return row;
  }

  async stopPreview(taskId: string, reason = "Stopped by operator"): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const rows = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(and(eq(taskPreviews.taskId, taskId), inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"])))
      .orderBy(desc(taskPreviews.createdAt));

    if (rows.length === 0) {
      return this.getLatestForTask(taskId);
    }

    let latestStopped: TaskPreviewRow | null = null;
    for (const row of rows) {
      latestStopped = await this.stopPreviewRow(row, reason);
    }
    return latestStopped ? this.toDtoAsync(latestStopped) : null;
  }

  async extendPreview(taskId: string, minutes = 30): Promise<TaskPreviewDto> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(and(eq(taskPreviews.taskId, taskId), inArray(taskPreviews.status, ["STARTING", "RUNNING"])))
      .orderBy(desc(taskPreviews.createdAt))
      .limit(1);

    if (!row) {
      throw new HttpError(409, "No active preview found for this task.");
    }

    const nowMs = Date.now();
    const maxExpiresMs = nowMs + MAX_PREVIEW_TTL_MINUTES * 60_000;
    const baseMs = Math.max(row.expiresAt.getTime(), nowMs);
    const nextExpiresAt = new Date(Math.min(maxExpiresMs, baseMs + minutes * 60_000));

    const [updated] = await this.deps.db
      .update(taskPreviews)
      .set({ expiresAt: nextExpiresAt })
      .where(eq(taskPreviews.id, row.id))
      .returning();

    const finalRow = updated ?? row;
    await this.invalidatePreviewAndProject(finalRow);
    await this.deps.bus.emit(
      finalRow.taskId,
      "PREVIEW_EXTENDED",
      {
        previewId: finalRow.id,
        slug: finalRow.slug,
        expiresAt: finalRow.expiresAt.toISOString(),
      },
      finalRow.projectId,
    );

    return this.toDtoAsync(finalRow);
  }

  async promotePreview(taskId: string): Promise<TaskPreviewDto> {
    const task = await requireTask(taskId, this.deps.db, this.deps.bus);
    const runtime = await this.deps.registry.forProject(task.projectId);
    const projectSlug = runtime.project.slug;

    if (!isValidPreviewHostSlug(projectSlug, this.hostConfig.hostPrefix)) {
      throw new HttpError(
        400,
        `Project slug "${projectSlug}" cannot form a valid preview hostname with prefix "${this.hostConfig.hostPrefix}".`,
      );
    }

    const txResult = await this.deps.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`preview-main:${task.projectId}`}))`);

      const [row] = await tx
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.taskId, taskId), inArray(taskPreviews.status, ["STARTING", "RUNNING"])))
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);

      if (!row) {
        throw new HttpError(409, "No active preview found for this task.");
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        throw new HttpError(409, "Preview has expired.");
      }
      if (row.isMain) {
        return { kind: "already_main" as const, row, displaced: [] as TaskPreviewRow[] };
      }

      const displaced = await tx
        .update(taskPreviews)
        .set({ isMain: false })
        .where(and(eq(taskPreviews.projectId, task.projectId), eq(taskPreviews.isMain, true)))
        .returning();

      const [promoted] = await tx
        .update(taskPreviews)
        .set({ isMain: true, promotedAt: new Date() })
        .where(eq(taskPreviews.id, row.id))
        .returning();

      return { kind: "promoted" as const, row: promoted!, displaced };
    });

    this.invalidateHostKeys(
      projectSlug,
      txResult.row.slug,
      ...txResult.displaced.map((d) => d.slug),
    );

    if (txResult.kind === "promoted") {
      for (const prevMain of txResult.displaced) {
        if (prevMain.taskId !== task.id) {
          await this.deps.bus.emit(
            prevMain.taskId,
            "PREVIEW_DEMOTED",
            {
              previewId: prevMain.id,
              slug: prevMain.slug,
              reason: "Replaced by another task",
              replacedByTaskId: task.id,
            },
            prevMain.projectId,
          );
        }
      }

      const mainUrl = buildPreviewUrl(projectSlug, txResult.row.exposePath, this.hostConfig);
      await this.deps.bus.emit(
        task.id,
        "PREVIEW_PROMOTED",
        {
          previewId: txResult.row.id,
          slug: txResult.row.slug,
          mainUrl,
        },
        task.projectId,
      );
    }

    return this.toDto(txResult.row, projectSlug);
  }

  async demotePreview(taskId: string, reason = "Unpinned by operator"): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const rows = await this.deps.db
      .update(taskPreviews)
      .set({ isMain: false })
      .where(and(eq(taskPreviews.taskId, taskId), eq(taskPreviews.isMain, true)))
      .returning();

    if (rows.length === 0) {
      return this.getLatestForTask(taskId);
    }

    for (const row of rows) {
      await this.invalidatePreviewAndProject(row);
      await this.deps.bus.emit(
        row.taskId,
        "PREVIEW_DEMOTED",
        {
          previewId: row.id,
          slug: row.slug,
          reason,
        },
        row.projectId,
      );
    }

    const latest = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
    return this.toDtoAsync(latest);
  }

  async getProjectMainPreview(projectIdOrSlug: string): Promise<ProjectMainPreview> {
    const project = await requireProject(projectIdOrSlug, this.deps.db);
    const exposePath = project.config?.preview?.expose?.path ?? "/";
    const defaultMainUrl = isValidPreviewHostSlug(project.slug, this.hostConfig.hostPrefix)
      ? buildPreviewUrl(project.slug, exposePath, this.hostConfig)
      : null;

    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(
        and(
          eq(taskPreviews.projectId, project.id),
          eq(taskPreviews.isMain, true),
          inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
        ),
      )
      .orderBy(desc(taskPreviews.promotedAt), desc(taskPreviews.createdAt))
      .limit(1);

    if (!row || row.expiresAt.getTime() <= Date.now()) {
      return {
        projectId: project.id,
        projectSlug: project.slug,
        mainUrl: defaultMainUrl,
        preview: null,
        taskTitle: null,
      };
    }

    const [taskRow] = await this.deps.db
      .select({ title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .limit(1);

    const dto = this.toDto(row, project.slug);
    return {
      projectId: project.id,
      projectSlug: project.slug,
      mainUrl: dto.mainUrl ?? defaultMainUrl,
      preview: dto,
      taskTitle: taskRow?.title ?? null,
    };
  }

  async demoteProjectMainPreview(projectIdOrSlug: string): Promise<ProjectMainPreview> {
    const project = await requireProject(projectIdOrSlug, this.deps.db);
    const rows = await this.deps.db
      .update(taskPreviews)
      .set({ isMain: false })
      .where(and(eq(taskPreviews.projectId, project.id), eq(taskPreviews.isMain, true)))
      .returning();

    this.invalidateHostKeys(project.slug, ...rows.map((r) => r.slug));

    for (const row of rows) {
      await this.deps.bus.emit(
        row.taskId,
        "PREVIEW_DEMOTED",
        {
          previewId: row.id,
          slug: row.slug,
          reason: "Unpinned by operator",
        },
        row.projectId,
      );
    }

    return this.getProjectMainPreview(project.id);
  }

  private buildSessionForRow(row: TaskPreviewRow, hostSlug: string): PreviewSessionResponse {
    if (row.status === "STARTING") {
      throw new HttpError(409, "Preview is still starting up.");
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(409, "Preview has expired.");
    }

    const ticket = signPreviewTicket(this.signingKey, {
      previewId: row.id,
      slug: hostSlug,
      taskId: row.taskId,
    });
    const origin = buildPreviewOrigin(hostSlug, this.hostConfig);
    return {
      url: `${origin}${PREVIEW_AUTH_CALLBACK_PATH}?ticket=${encodeURIComponent(ticket)}`,
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  async createOpenSession(taskId: string, target: "task" | "main" = "task"): Promise<PreviewSessionResponse> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(and(eq(taskPreviews.taskId, taskId), inArray(taskPreviews.status, ["STARTING", "RUNNING"])))
      .orderBy(desc(taskPreviews.createdAt))
      .limit(1);

    if (!row) {
      throw new HttpError(409, "No active preview found for this task.");
    }

    if (target === "main") {
      if (!row.isMain) {
        throw new HttpError(409, "Preview is not promoted to the project's Main Preview.");
      }
      const projectSlug = await this.resolveProjectSlug(row.projectId);
      if (!projectSlug || !isValidPreviewHostSlug(projectSlug, this.hostConfig.hostPrefix)) {
        throw new HttpError(400, "Project slug does not support Main Preview hostnames.");
      }
      return this.buildSessionForRow(row, projectSlug);
    }

    return this.buildSessionForRow(row, row.slug);
  }

  async createProjectMainOpenSession(projectIdOrSlug: string): Promise<PreviewSessionResponse> {
    const project = await requireProject(projectIdOrSlug, this.deps.db);
    if (!isValidPreviewHostSlug(project.slug, this.hostConfig.hostPrefix)) {
      throw new HttpError(400, "Project slug does not support Main Preview hostnames.");
    }

    const [row] = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(
        and(
          eq(taskPreviews.projectId, project.id),
          eq(taskPreviews.isMain, true),
          inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
        ),
      )
      .orderBy(desc(taskPreviews.promotedAt), desc(taskPreviews.createdAt))
      .limit(1);

    if (!row) {
      throw new HttpError(409, "No Main Preview is currently pinned for this project.");
    }

    return this.buildSessionForRow(row, project.slug);
  }

  async reconcilePreviews(): Promise<void> {
    const active = await this.deps.db
      .select()
      .from(taskPreviews)
      .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"]));

    const nowMs = Date.now();
    for (const row of active) {
      if (row.expiresAt.getTime() <= nowMs) {
        await this.stopPreviewRow(row, "Preview TTL expired").catch(() => undefined);
        continue;
      }

      const startedMs = (row.startedAt ?? row.createdAt).getTime();
      if (row.status === "STARTING" && nowMs - startedMs > STARTUP_TIMEOUT_MS) {
        const msg = "Preview timed out while starting";
        await this.deps.db
          .update(taskPreviews)
          .set({ status: "FAILED", isMain: false, stoppedAt: new Date(), error: msg })
          .where(eq(taskPreviews.id, row.id))
          .catch(() => undefined);
        this.activeRunSpecs.delete(row.id);
        await this.invalidatePreviewAndProject(row).catch(() => undefined);
        this.metaCache.delete(row.id);
        if (row.sandboxId && this.sandboxManager) {
          await this.sandboxManager
            .sendRunControl(row.sandboxId, {
              type: "RUN_CONTROL",
              runId: row.id,
              kind: "CANCEL",
              message: msg,
            })
            .catch(() => undefined);
          await this.sandboxManager.onRunCompleted(row.sandboxId, row.id).catch(() => undefined);
        } else if (row.executionRef) {
          await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
        }
        await this.deps.bus
          .emit(row.taskId, "PREVIEW_FAILED", { previewId: row.id, slug: row.slug, error: msg }, row.projectId)
          .catch(() => undefined);
        continue;
      }

      if (!row.executionRef) {
        if (nowMs - startedMs > this.reconcileGraceMs) {
          const msg = "Preview worker never registered an execution reference";
          await this.deps.db
            .update(taskPreviews)
            .set({ status: "FAILED", isMain: false, stoppedAt: new Date(), error: msg })
            .where(eq(taskPreviews.id, row.id))
            .catch(() => undefined);
          this.activeRunSpecs.delete(row.id);
          await this.invalidatePreviewAndProject(row).catch(() => undefined);
          this.metaCache.delete(row.id);
          await this.deps.bus
            .emit(row.taskId, "PREVIEW_FAILED", { previewId: row.id, slug: row.slug, error: msg }, row.projectId)
            .catch(() => undefined);
        }
        continue;
      }

      const execStatus = await this.deps.executionPlane.inspect(row.executionRef).catch(() => null);
      if (!execStatus || execStatus.state === "RUNNING") continue;
      if (row.status === "STARTING" && nowMs - startedMs < this.reconcileGraceMs) continue;

      const failed = execStatus.exitCode !== 0 && execStatus.error !== null;
      const nextStatus = failed ? ("FAILED" as const) : ("STOPPED" as const);
      const errMsg = execStatus.error ?? (failed ? `Preview exited (${execStatus.exitCode ?? "?"})` : "Preview container stopped");

      await this.deps.db
        .update(taskPreviews)
        .set({
          status: nextStatus,
          isMain: false,
          stoppedAt: new Date(),
          error: nextStatus === "FAILED" ? errMsg : null,
        })
        .where(eq(taskPreviews.id, row.id))
        .catch(() => undefined);
      this.activeRunSpecs.delete(row.id);
      await this.invalidatePreviewAndProject(row).catch(() => undefined);
      this.metaCache.delete(row.id);
      this.logEmitter.emit(`end:${row.id}`);

      await this.deps.bus
        .emit(
          row.taskId,
          nextStatus === "FAILED" ? "PREVIEW_FAILED" : "PREVIEW_STOPPED",
          nextStatus === "FAILED"
            ? { previewId: row.id, slug: row.slug, error: errMsg }
            : { previewId: row.id, slug: row.slug, reason: errMsg },
          row.projectId,
        )
        .catch(() => undefined);
    }
  }
}

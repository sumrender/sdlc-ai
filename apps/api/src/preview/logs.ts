import { and, desc, eq } from "drizzle-orm";
import { redactSecrets, type PreviewLogLine, type ProjectConfigV3, type WorkerLogBatch } from "@sdlc-ai/shared";
import { taskPreviews, tasks, type TaskPreviewRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { withheldLinesNotice } from "../execution/log-redaction.js";
import { isUuid, parseSnapshotConfig, requireProject, requireTask } from "../pipeline/tasks.js";
import type { PreviewContext, PreviewLogBuffer, PreviewMeta } from "./context.js";
import type { PreviewReadModel } from "./read-model.js";

const MAX_PREVIEW_LOG_LINES = 1_000;
const MAX_PREVIEW_LOG_BUFFERS = 20;

export interface PreviewLogsContext {
  preview: TaskPreviewRow | null;
  services: string[];
  sidecars: string[];
  secretValues: string[];
}

/** Buffers, redacts and streams preview service logs, and resolves the context log readers need. */
export class PreviewLogs {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly readModel: PreviewReadModel,
  ) {}

  async onPreviewLogs(previewId: string, batch: WorkerLogBatch): Promise<void> {
    const serviceEntries = batch.entries.filter(
      (entry): entry is typeof entry & { source: string } =>
        typeof entry.source === "string" && entry.source.length > 0,
    );
    if (serviceEntries.length === 0) return;

    let meta = this.ctx.state.metaCache.get(previewId);
    if (!meta) {
      if (!isUuid(previewId)) return;
      const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
        tx
          .select({ orgId: taskPreviews.orgId, taskId: taskPreviews.taskId, projectId: taskPreviews.projectId })
          .from(taskPreviews)
          .where(eq(taskPreviews.id, previewId))
          .limit(1),
      );
      if (!row) return;
      meta = row;
      this.ctx.state.metaCache.set(previewId, meta);
    }

    const runtime = await this.ctx.projectRuntimeOrNull(
      meta.orgId,
      meta.projectId,
      `log redaction of preview ${previewId}`,
    );
    const activeSpec = this.ctx.state.activeRunSpecs.get(previewId);
    const secretValues = [
      ...(runtime ? Object.values(runtime.secrets) : []),
      ...(activeSpec ? Object.values(activeSpec.resolvedSecrets) : []),
    ];

    // Without the secret values nothing can be redacted, so a notice stands in for the lines.
    const entries =
      runtime || activeSpec
        ? serviceEntries
        : [
            {
              source: "system",
              stream: "stdout" as const,
              line: withheldLinesNotice(serviceEntries.length),
              at: serviceEntries[0]!.at,
            },
          ];

    const buf = this.bufferFor(previewId, meta);
    for (const entry of entries) {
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
      this.ctx.state.logEmitter.emit(`log:${previewId}`, logLine);
    }
  }

  /** The preview's line buffer, evicting another one (finished previews first) when too many are held. */
  private bufferFor(previewId: string, meta: Pick<PreviewMeta, "taskId" | "projectId">): PreviewLogBuffer {
    const { serviceLogs, activeRunSpecs } = this.ctx.state;
    const existing = serviceLogs.get(previewId);
    if (existing) return existing;

    if (serviceLogs.size >= MAX_PREVIEW_LOG_BUFFERS) {
      let evictKey: string | undefined;
      for (const key of serviceLogs.keys()) {
        if (!activeRunSpecs.has(key)) {
          evictKey = key;
          break;
        }
      }
      evictKey ??= serviceLogs.keys().next().value;
      if (evictKey !== undefined) {
        serviceLogs.delete(evictKey);
      }
    }
    const created: PreviewLogBuffer = { taskId: meta.taskId, projectId: meta.projectId, lines: [] };
    serviceLogs.set(previewId, created);
    return created;
  }

  getBufferedServiceLogs(previewId: string): PreviewLogLine[] {
    return [...(this.ctx.state.serviceLogs.get(previewId)?.lines ?? [])];
  }

  subscribeServiceLogs(
    previewId: string,
    onLine: (line: PreviewLogLine) => void,
    onEnd: () => void,
  ): () => void {
    const logEvent = `log:${previewId}`;
    const endEvent = `end:${previewId}`;
    this.ctx.state.logEmitter.on(logEvent, onLine);
    this.ctx.state.logEmitter.on(endEvent, onEnd);
    return () => {
      this.ctx.state.logEmitter.off(logEvent, onLine);
      this.ctx.state.logEmitter.off(endEvent, onEnd);
    };
  }

  dropLogsForTask(taskId: string): void {
    for (const [previewId, entry] of this.ctx.state.serviceLogs.entries()) {
      if (entry.taskId === taskId) {
        this.ctx.state.serviceLogs.delete(previewId);
      }
    }
  }

  dropLogsForProject(projectId: string): void {
    for (const [previewId, entry] of this.ctx.state.serviceLogs.entries()) {
      if (entry.projectId === projectId) {
        this.ctx.state.serviceLogs.delete(previewId);
      }
    }
  }

  private async buildLogsContextForRow(
    orgId: string,
    projectId: string,
    row: TaskPreviewRow | null,
    configSnapshot: ProjectConfigV3 | null = null,
  ): Promise<PreviewLogsContext> {
    const runtime = await this.ctx.projectRuntimeOrNull(
      orgId,
      projectId,
      row ? `logs context of preview ${row.id}` : "preview logs context",
    );
    const config = parseSnapshotConfig(configSnapshot) ?? runtime?.config ?? null;
    const previewCfg = config?.preview ?? runtime?.config.preview ?? null;
    const activeSpec = row ? this.ctx.state.activeRunSpecs.get(row.id) : undefined;
    // Readers fetch raw output for these names, so none are listed when it could not be redacted.
    const canRedact = Boolean(runtime || activeSpec);
    const services = canRedact ? (previewCfg?.processes.map((p) => p.name) ?? []) : [];
    const sidecars = canRedact ? (config?.runtime.sidecars.map((s) => s.name) ?? []) : [];
    const secretValues = [
      ...(runtime ? Object.values(runtime.secrets) : []),
      ...(activeSpec ? Object.values(activeSpec.resolvedSecrets) : []),
    ];

    return {
      preview: row,
      services,
      sidecars,
      secretValues,
    };
  }

  async getPreviewLogsContext(
    orgId: string,
    taskId: string,
  ): Promise<PreviewLogsContext> {
    const { task, row } = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const foundTask = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
      const [foundPreview] = await tx
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.taskId, foundTask.id)))
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);
      return { task: foundTask, row: foundPreview ?? null };
    });

    return this.buildLogsContextForRow(orgId, task.projectId, row, task.configSnapshot);
  }

  async getPreviewLogsContextById(
    orgId: string,
    previewId: string,
  ): Promise<PreviewLogsContext> {
    if (!isUuid(previewId)) {
      throw new HttpError(404, "Preview not found");
    }
    const row = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, previewId)))
        .limit(1);
      return found ?? null;
    });
    if (!row) {
      throw new HttpError(404, "Preview not found");
    }
    const rowTaskId = row.taskId;
    const configSnapshot = rowTaskId
      ? await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
          const [t] = await tx
            .select({ configSnapshot: tasks.configSnapshot })
            .from(tasks)
            .where(and(eq(tasks.orgId, orgId), eq(tasks.id, rowTaskId)))
            .limit(1);
          return t?.configSnapshot ?? null;
        })
      : null;
    return this.buildLogsContextForRow(orgId, row.projectId, row, configSnapshot);
  }

  async getProjectPreviewLogsContext(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<PreviewLogsContext> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const row = await this.readModel.findLatestStandaloneRow(orgId, project.id, branchName);
    return this.buildLogsContextForRow(orgId, project.id, row, null);
  }
}

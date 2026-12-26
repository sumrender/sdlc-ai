import { and, eq } from "drizzle-orm";
import { RunSpecSchema, type ProjectConfigV3, type RunSpec } from "@sdlc-ai/shared";
import { tasks, type TaskPreviewRow, type TaskRow } from "../db/schema.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { isUuid, parseSnapshotConfig } from "../pipeline/tasks.js";
import { buildPreviewResolvedSecrets } from "../pipeline/workflow/helpers.js";
import type { PreviewContext } from "./context.js";

export interface EffectivePreviewConfig {
  config: ProjectConfigV3;
  previewCfg: NonNullable<ProjectConfigV3["preview"]>;
}

/**
 * The config a preview runs with: the Task's snapshot when there is one, borrowing the project's current
 * `preview` section if the snapshot predates it. Null when neither has a preview section.
 */
export function resolvePreviewConfig(task: TaskRow | null, runtime: ProjectRuntime): EffectivePreviewConfig | null {
  const baseConfig = (task ? parseSnapshotConfig(task.configSnapshot) : null) ?? runtime.config;
  const previewCfg = baseConfig.preview ?? runtime.config.preview;
  if (!previewCfg) return null;
  return { config: baseConfig.preview ? baseConfig : { ...baseConfig, preview: previewCfg }, previewCfg };
}

export interface PreviewRunSpecInput {
  row: TaskPreviewRow;
  /** Null for a standalone project preview. */
  task: TaskRow | null;
  runtime: ProjectRuntime;
  config: ProjectConfigV3;
  /** Whether the worker is told to fetch the preview's branch explicitly (`repo.ref`). */
  pinBranchRef: boolean;
  workerControlPlaneUrl: string;
  timeoutSec: number;
}

export function buildPreviewRunSpec(input: PreviewRunSpecInput): RunSpec {
  const { row, task, runtime, config, pinBranchRef, workerControlPlaneUrl: base, timeoutSec } = input;
  const { owner, repo, defaultBranch } = runtime.primaryRepo;
  const runUrl = `${base}/internal/runs/${row.id}`;

  return RunSpecSchema.parse({
    runId: row.id,
    runKind: "PREVIEW",
    taskId: task ? task.id : row.id,
    projectId: runtime.project.id,
    stageId: "preview",
    stageKind: "HUMAN_REVIEW",
    stageVisit: task ? task.stageVisit : 1,
    attempt: 1,
    repo: {
      owner,
      repo,
      defaultBranch,
      branchName: row.branchName,
      ...(pinBranchRef ? { ref: row.branchName } : {}),
      ...(row.commitSha ? { headSha: row.commitSha } : {}),
    },
    task: task
      ? {
          title: task.title,
          description: task.description,
          plan: task.plan,
          pendingFeedback: task.pendingFeedback,
          pullRequestNumber: task.pullRequestNumber,
          pullRequestUrl: task.pullRequestUrl,
        }
      : {
          title: `Project Preview (${row.branchName})`,
          description: `Standalone preview for ${owner}/${repo} on branch ${row.branchName}`,
          plan: null,
          pendingFeedback: null,
          pullRequestNumber: null,
          pullRequestUrl: null,
        },
    config,
    gitProxyUrl: `${base}/internal/proxy/git/${runtime.project.id}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
    llmProxyUrl: `${base}/internal/proxy/llm`,
    artifactUploadUrl: `${runUrl}/artifacts`,
    logUrl: `${runUrl}/logs`,
    completeUrl: `${runUrl}/complete`,
    controlUrl: `${runUrl}/control`,
    stateUrl: `${runUrl}/state`,
    previewReadyUrl: `${runUrl}/preview-ready`,
    agentPrompt: null,
    resolvedSecrets: buildPreviewResolvedSecrets(config, runtime.secrets),
    componentIds: config.components.map((c) => c.id),
    commandGateCommands: [],
    verifyComponentId: null,
    reviewerId: null,
    model: null,
    timeoutSec,
  });
}

/** Serves RunSpecs to preview workers, rebuilding them from the database after a control-plane restart. */
export class PreviewRunSpecs {
  constructor(private readonly ctx: PreviewContext) {}

  async getRunSpecForPreview(previewId: string): Promise<RunSpec | null> {
    const cached = this.ctx.state.activeRunSpecs.get(previewId);
    if (cached) return cached;
    if (!isUuid(previewId)) return null;

    const row = await this.ctx.findRowAnyOrg(previewId);
    if (!row) return null;

    const rowTaskId = row.taskId;
    const task = rowTaskId
      ? await this.ctx.deps.dbScope.forOrg(row.orgId).query(async (tx) => {
          const [found] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, row.orgId), eq(tasks.id, rowTaskId)))
            .limit(1);
          return found ?? null;
        })
      : null;
    if (row.taskId && !task) return null;

    const runtime = await this.ctx.deps.registry.forProject(row.orgId, task ? task.projectId : row.projectId);
    const effective = resolvePreviewConfig(task, runtime);
    if (!effective) return null;

    const spec = buildPreviewRunSpec({
      row,
      task,
      runtime,
      config: effective.config,
      pinBranchRef: !task && Boolean(row.commitSha),
      workerControlPlaneUrl: this.ctx.deps.workerControlPlaneUrl,
      timeoutSec: Math.max(60, Math.ceil((row.expiresAt.getTime() - Date.now()) / 1000)),
    });

    if (row.status === "STARTING" || row.status === "RUNNING") {
      this.ctx.state.activeRunSpecs.set(row.id, spec);
      this.ctx.state.metaCache.set(row.id, {
        orgId: row.orgId,
        taskId: row.taskId,
        projectId: row.projectId,
        previewSlug: runtime.project.previewSlug,
      });
    }
    return spec;
  }
}

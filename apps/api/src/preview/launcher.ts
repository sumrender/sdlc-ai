import { and, desc, eq, inArray } from "drizzle-orm";
import {
  PREVIEW_BRIDGE_PORT,
  type ProjectConfigV3,
  type RunSpec,
  type StartProjectPreviewInput,
  type TaskPreviewDto,
} from "@sdlc-ai/shared";
import { agentRuns, taskPreviews, type TaskPreviewRow, type TaskRow } from "../db/schema.js";
import { errorMessage, HttpError } from "../errors.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import type { TaskSandboxManager } from "../execution/sandbox-manager.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { resolveVcsTokenOrEmpty } from "../integrations/vcs-token.js";
import { requireTask } from "../pipeline/tasks.js";
import type { PreviewAllocator, PreviewLaunchTarget } from "./allocation.js";
import { ACTIVE_PREVIEW_STATUSES, type PreviewContext } from "./context.js";
import type { PreviewPromotion } from "./promotion.js";
import { buildPreviewRunSpec, resolvePreviewConfig } from "./run-spec.js";

interface PreviewLaunchRequest {
  orgId: string;
  runtime: ProjectRuntime;
  config: ProjectConfigV3;
  previewCfg: NonNullable<ProjectConfigV3["preview"]>;
  branchName: string;
  headSha?: string;
  ttlMinutes: number;
  target: PreviewLaunchTarget;
}

/** A freshly allocated preview together with everything needed to start its worker. */
interface PreviewDispatch {
  request: PreviewLaunchRequest;
  created: TaskPreviewRow;
  efsAccessPointId?: string;
  runTaskId: string;
  resolvedSecrets: RunSpec["resolvedSecrets"];
  runSpecUrl: string;
  runToken: string;
}

/** Starts Task and standalone previews: allocates the row, then launches (or dispatches to) a worker. */
export class PreviewLauncher {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly allocator: PreviewAllocator,
    private readonly promotion: PreviewPromotion,
  ) {}

  private async allocateAndLaunchPreview(request: PreviewLaunchRequest): Promise<TaskPreviewDto> {
    const { orgId, runtime, target } = request;
    const previewSlug = runtime.project.previewSlug;
    const allocation = await this.allocator.allocate({
      orgId,
      projectId: runtime.project.id,
      expose: request.previewCfg.expose,
      branchName: request.branchName,
      headSha: request.headSha,
      ttlMinutes: request.ttlMinutes,
      target,
    });

    if (allocation.kind === "existing") {
      if (target.kind === "standalone" && target.promoteToMain && !allocation.row.isMain) {
        return this.promotion.promotePreviewById(orgId, allocation.row.id);
      }
      return this.ctx.toDto(allocation.row, previewSlug);
    }

    const created = allocation.row;
    await this.ctx.invalidatePreviewAndProject(orgId, created, previewSlug);
    this.ctx.state.metaCache.set(created.id, {
      orgId,
      taskId: created.taskId,
      projectId: created.projectId,
      previewSlug,
    });

    try {
      const dispatch = this.prepareDispatch(request, created, allocation.efsAccessPointId);
      const finalRow =
        target.kind === "task" && this.ctx.sandboxManager?.isEnabled()
          ? await this.dispatchToSandbox(dispatch, target.task, this.ctx.sandboxManager)
          : await this.launchContainer(dispatch);
      await this.ctx.invalidatePreviewAndProject(orgId, finalRow, previewSlug);

      if (target.kind === "task") {
        await this.ctx.deps.bus.emit(
          target.task.id,
          "PREVIEW_STARTED",
          {
            previewId: finalRow.id,
            slug: finalRow.slug,
            branchName: finalRow.branchName,
            ttlMinutes: finalRow.ttlMinutes,
          },
          { orgId, projectId: runtime.project.id },
        );
        return this.ctx.toDto(finalRow, previewSlug);
      }

      if (target.promoteToMain) {
        return await this.promotion.promotePreviewById(orgId, finalRow.id);
      }

      return this.ctx.toDto(finalRow, previewSlug);
    } catch (err) {
      await this.recordLaunchFailure(request, created, err);
      throw err;
    }
  }

  /** Builds and registers the RunSpec and mints the run token for a new preview row. */
  private prepareDispatch(
    request: PreviewLaunchRequest,
    created: TaskPreviewRow,
    efsAccessPointId: string | undefined,
  ): PreviewDispatch {
    const { orgId, runtime, config, target } = request;
    const { runTokenSecret, workerControlPlaneUrl } = this.ctx.deps;
    const runTaskId = target.kind === "task" ? target.task.id : created.id;

    const timeoutSec = this.ctx.workerTimeoutSec(created);

    const spec = buildPreviewRunSpec({
      row: created,
      task: target.kind === "task" ? target.task : null,
      runtime,
      config,
      pinBranchRef: target.kind === "standalone" && Boolean(target.commitShaInput),
      workerControlPlaneUrl,
      timeoutSec,
    });
    this.ctx.state.activeRunSpecs.set(created.id, spec);

    const runToken = mintRunTokenForStage(
      {
        orgId,
        runId: created.id,
        taskId: runTaskId,
        projectId: runtime.project.id,
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        runKind: "PREVIEW",
        allowedBranch: created.branchName,
        // Refused as soon as the preview ends, whatever its expiry (see `rejectIfRunInactive`).
        ttlSec: timeoutSec + 300,
      },
      runTokenSecret,
    );

    return {
      request,
      created,
      efsAccessPointId,
      runTaskId,
      resolvedSecrets: spec.resolvedSecrets,
      runSpecUrl: `${workerControlPlaneUrl}/internal/runs/${created.id}/spec`,
      runToken,
    };
  }

  /** Runs the preview inside the Task's own sandbox. */
  private async dispatchToSandbox(
    dispatch: PreviewDispatch,
    task: TaskRow,
    sandboxManager: TaskSandboxManager,
  ): Promise<TaskPreviewRow> {
    const { request, created, runSpecUrl, runToken } = dispatch;
    const sandbox = await sandboxManager.ensureSandbox(
      task,
      request.runtime,
      request.config,
      created.commitSha ?? null,
    );
    const refs = { executionRef: sandbox.executionRef, sandboxId: sandbox.id };
    const updated = await this.saveExecutionRefs(request.orgId, created.id, refs);
    await sandboxManager.dispatchRun(sandbox, { runId: created.id, runSpecUrl, runToken });
    return updated ?? { ...created, ...refs };
  }

  /** Runs the preview in its own container. */
  private async launchContainer(dispatch: PreviewDispatch): Promise<TaskPreviewRow> {
    const { request, created, efsAccessPointId, runTaskId, resolvedSecrets, runSpecUrl, runToken } = dispatch;
    const { orgId, runtime, config } = request;
    const handle = await this.ctx.deps.executionPlane.launch({
      orgId,
      ...(efsAccessPointId ? { efsAccessPointId } : {}),
      runId: created.id,
      taskId: runTaskId,
      projectId: runtime.project.id,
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
    const updated = await this.saveExecutionRefs(orgId, created.id, { executionRef: handle.executionRef });
    return updated ?? created;
  }

  private async saveExecutionRefs(
    orgId: string,
    previewId: string,
    refs: { executionRef: string | null; sandboxId?: string },
  ): Promise<TaskPreviewRow | undefined> {
    const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set(refs)
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, previewId)))
        .returning(),
    );
    return updated;
  }

  /** Best-effort bookkeeping after a failed launch; the caller rethrows the original error. */
  private async recordLaunchFailure(
    request: PreviewLaunchRequest,
    created: TaskPreviewRow,
    err: unknown,
  ): Promise<void> {
    const { orgId, runtime, target } = request;
    const msg = errorMessage(err);
    const settled = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) =>
        tx
          .update(taskPreviews)
          .set({
            status: "FAILED",
            isMain: false,
            stoppedAt: new Date(),
            error: `Failed to launch preview: ${msg}`,
          })
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.id, created.id),
              inArray(taskPreviews.status, [...ACTIVE_PREVIEW_STATUSES]),
            ),
          )
          .returning({ id: taskPreviews.id }),
      )
      .catch(() => null);
    await this.ctx
      .invalidatePreviewAndProject(orgId, created, runtime.project.previewSlug)
      .catch(() => undefined);
    this.ctx.endPreview(created.id);

    // Nothing updated: the preview was stopped while launching, which was already announced.
    if (target.kind === "task" && settled?.length !== 0) {
      await this.ctx.deps.bus
        .emit(
          target.task.id,
          "PREVIEW_FAILED",
          { previewId: created.id, slug: created.slug, error: msg },
          { orgId, projectId: runtime.project.id },
        )
        .catch(() => undefined);
    }
  }

  async startPreview(orgId: string, taskId: string, opts: { ttlMinutes?: number } = {}): Promise<TaskPreviewDto> {
    const task = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    if (!task.branchName) {
      throw new HttpError(409, "Task does not have a feature branch yet. Complete Development first.");
    }

    const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
    const effective = resolvePreviewConfig(task, runtime);
    if (!effective?.previewCfg.enabled) {
      throw new HttpError(400, "Project config does not have an enabled preview configuration.");
    }
    const { config, previewCfg } = effective;
    const ttlMinutes = opts.ttlMinutes ?? previewCfg.ttlMinutes;

    const [latestDev] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, orgId),
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.agent, "DEVELOPER"),
            eq(agentRuns.status, "COMPLETED"),
          ),
        )
        .orderBy(desc(agentRuns.createdAt))
        .limit(1),
    );

    let headSha: string | undefined;
    if (latestDev) {
      const token = await runtime.resolveVcsToken();
      if (token) {
        const fetched = await runtime.vcs
          .getBranchHeadSha(
            { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, branch: task.branchName },
            token,
          )
          .catch((err: unknown) => {
            console.warn(`[preview] head commit lookup failed for Task ${taskId}: ${errorMessage(err)}`);
            return null;
          });
        if (fetched) headSha = fetched;
      }
    }

    return this.allocateAndLaunchPreview({
      orgId,
      runtime,
      config,
      previewCfg,
      branchName: task.branchName,
      headSha,
      ttlMinutes,
      target: { kind: "task", task },
    });
  }

  async startProjectPreview(
    orgId: string,
    projectIdOrSlug: string,
    opts: StartProjectPreviewInput = {},
  ): Promise<TaskPreviewDto> {
    const runtime = await this.ctx.deps.registry.forProject(orgId, projectIdOrSlug);
    if (runtime.project.archivedAt !== null) {
      throw new HttpError(409, "Archived projects cannot start previews.");
    }

    const config = runtime.config;
    const previewCfg = config.preview;
    if (!previewCfg || !previewCfg.enabled) {
      throw new HttpError(400, "Project config does not have an enabled preview configuration.");
    }

    const branchName = opts.branchName?.trim() || runtime.primaryRepo.defaultBranch;
    const ttlMinutes = opts.ttlMinutes ?? previewCfg.ttlMinutes;
    const owner = runtime.primaryRepo.owner;
    const repo = runtime.primaryRepo.repo;

    const token = await resolveVcsTokenOrEmpty(runtime, `project preview on ${branchName}`);
    const isFakes = this.ctx.isFakeVcs(runtime, token);
    if (!isFakes && !token) {
      throw new HttpError(
        400,
        "GitHub App installation is not connected for this project. Connect GitHub App in Project Settings before starting a preview.",
      );
    }

    let headSha: string | undefined = opts.commitSha?.trim() || undefined;
    if (!headSha && token) {
      const fetched = await runtime.vcs
        .getBranchHeadSha({ owner, repo, branch: branchName }, token)
        .catch((err: unknown) => {
          console.warn(`[preview] head commit lookup failed for project ${runtime.project.id}: ${errorMessage(err)}`);
          // A failed lookup says nothing about whether the requested branch exists.
          if (!isFakes && opts.branchName) {
            throw new HttpError(502, `Could not look up branch "${branchName}" in ${owner}/${repo}. Please retry.`);
          }
          return null;
        });
      if (fetched) {
        headSha = fetched;
      } else if (!isFakes && opts.branchName) {
        throw new HttpError(404, `Branch "${branchName}" was not found in ${owner}/${repo}.`);
      }
    }

    return this.allocateAndLaunchPreview({
      orgId,
      runtime,
      config,
      previewCfg,
      branchName,
      headSha,
      ttlMinutes,
      target: {
        kind: "standalone",
        commitShaInput: opts.commitSha,
        promoteToMain: opts.promoteToMain,
      },
    });
  }
}

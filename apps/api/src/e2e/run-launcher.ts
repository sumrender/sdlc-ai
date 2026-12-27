import { and, eq, inArray, sql } from "drizzle-orm";
import {
  MAX_CONCURRENT_E2E_RUNS_ERROR_CODE,
  topologicalSortComponents,
  type E2eRunDetailDto,
  type E2eTriggerSource,
  type ProjectConfigV3,
  type StartE2eRunInput,
  type VerifyCaptureConfig,
} from "@sdlc-ai/shared";
import { e2eRuns, organizations, type E2eRunRow } from "../db/schema.js";
import { errorMessage, HttpError } from "../errors.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { resolveVcsTokenOrFake } from "../integrations/vcs-token.js";
import type { E2eContext } from "./context.js";
import { toDetailDto } from "./dto.js";
import type { E2eReadModel } from "./read-model.js";
import type { E2eRunSpecs } from "./run-specs.js";

const E2E_START_LOCK_KEY = 424_244;
const DEFAULT_CAPTURE: VerifyCaptureConfig = {
  video: "retain-on-failure",
  trace: "retain-on-failure",
  htmlReport: true,
};

type NewE2eRunValues = Omit<typeof e2eRuns.$inferInsert, "id" | "orgId" | "status" | "createdAt" | "updatedAt">;

interface InsertedRun {
  created: E2eRunRow;
  efsAccessPointId: string | undefined;
}

/** The requested components (deduplicated, in request order), or every verifiable one in dependency order. */
function resolveTargetComponents(config: ProjectConfigV3, input: StartE2eRunInput, projectSlug: string): string[] {
  const sortedComponents = topologicalSortComponents(config.components);
  const compById = new Map(sortedComponents.map((c) => [c.id, c]));

  const requestedIds = [
    ...(input.componentId ? [input.componentId] : []),
    ...(input.componentIds ?? []),
  ];
  if (requestedIds.length > 0) {
    const seen = new Set<string>();
    const targetComponentIds: string[] = [];
    for (const id of requestedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const comp = compById.get(id);
      if (!comp) {
        throw new HttpError(400, `Unknown component "${id}" in project "${projectSlug}"`);
      }
      if (!comp.verify) {
        throw new HttpError(400, `Component "${id}" does not define a verify configuration`);
      }
      targetComponentIds.push(id);
    }
    return targetComponentIds;
  }

  const targetComponentIds = sortedComponents.filter((c) => Boolean(c.verify)).map((c) => c.id);
  if (targetComponentIds.length === 0) {
    throw new HttpError(400, `Project "${projectSlug}" has no components with a verify configuration`);
  }
  return targetComponentIds;
}

/** Capture settings: the request wins, then the first target component's config, then the defaults. */
function resolveCapture(
  config: ProjectConfigV3,
  targetComponentIds: readonly string[],
  input: StartE2eRunInput,
): VerifyCaptureConfig {
  const firstVerifyCapture = config.components.find((c) => c.id === targetComponentIds[0])?.verify?.capture;
  return {
    video: input.capture?.video ?? firstVerifyCapture?.video ?? DEFAULT_CAPTURE.video,
    trace: input.capture?.trace ?? firstVerifyCapture?.trace ?? DEFAULT_CAPTURE.trace,
    htmlReport: input.capture?.htmlReport ?? firstVerifyCapture?.htmlReport ?? DEFAULT_CAPTURE.htmlReport,
  };
}

/** Resolves what to check out: explicit ref, else the PR head, else the default branch, plus its head SHA. */
async function resolveCheckout(
  runtime: ProjectRuntime,
  input: StartE2eRunInput,
): Promise<{ ref: string; commitSha: string | null }> {
  const pullRequestNumber = input.pullRequestNumber ?? null;
  let ref = input.ref?.trim() || "";
  let commitSha = input.commitSha?.trim() || null;

  if (!ref && pullRequestNumber !== null) {
    const token = await resolveVcsTokenOrFake(runtime, "E2E run setup");
    if (token) {
      const pr = await runtime.vcs
        .getPullRequest(
          { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, pullNumber: pullRequestNumber },
          token,
        )
        .catch(() => null);
      if (pr?.head) {
        ref = pr.head;
      }
    }
    if (!ref) {
      ref = `refs/pull/${pullRequestNumber}/head`;
    }
  }

  if (!ref) {
    ref = runtime.primaryRepo.defaultBranch;
  }

  if (!commitSha && !ref.startsWith("refs/")) {
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      commitSha = ref;
    } else {
      const token = await resolveVcsTokenOrFake(runtime, "E2E run setup");
      if (token) {
        commitSha = await runtime.vcs
          .getBranchHeadSha(
            { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, branch: ref },
            token,
          )
          .catch(() => null);
      }
    }
  }

  return { ref, commitSha };
}

/** Validates, records and launches standalone E2E runs within the org's concurrency limit. */
export class E2eRunLauncher {
  constructor(
    private readonly ctx: E2eContext,
    private readonly readModel: E2eReadModel,
    private readonly runSpecs: E2eRunSpecs,
  ) {}

  async startRun(
    orgId: string,
    projectIdOrSlug: string,
    input: StartE2eRunInput,
    triggerSource: E2eTriggerSource = "api",
  ): Promise<E2eRunDetailDto> {
    const runtime = await this.ctx.deps.registry.forProject(orgId, projectIdOrSlug);
    if (runtime.project.archivedAt !== null) {
      throw new HttpError(409, "Archived projects cannot run standalone E2E suites");
    }

    const config = runtime.config;
    const componentIds = resolveTargetComponents(config, input, runtime.project.slug);
    const capture = resolveCapture(config, componentIds, input);
    const { ref, commitSha } = await resolveCheckout(runtime, input);

    const { created, efsAccessPointId } = await this.insertRun(orgId, {
      projectId: runtime.project.id,
      triggerSource,
      ref,
      commitSha,
      pullRequestNumber: input.pullRequestNumber ?? null,
      componentIds,
      capture,
      grep: input.grep?.trim() || null,
      specPaths: input.specPaths ?? [],
      postPrComment: input.postPrComment ?? false,
      configHash: runtime.project.configHash,
      configSnapshot: config,
      timeoutSec: input.timeoutSec ?? 1800,
    });
    return this.launchRun(orgId, runtime, created, efsAccessPointId);
  }

  /** Inserts the QUEUED row; the advisory lock makes the concurrency check and the insert atomic. */
  private async insertRun(orgId: string, values: NewE2eRunValues): Promise<InsertedRun> {
    return this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${E2E_START_LOCK_KEY})`);
      const activeRows = await tx
        .select({ id: e2eRuns.id })
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), inArray(e2eRuns.status, ["QUEUED", "RUNNING"])));
      if (activeRows.length >= this.ctx.maxConcurrentRuns) {
        throw new HttpError(
          429,
          `Organization already has ${activeRows.length} active standalone E2E run(s) (limit ${this.ctx.maxConcurrentRuns}).`,
          MAX_CONCURRENT_E2E_RUNS_ERROR_CODE,
        );
      }

      const [orgRow] = await tx
        .select({ efsAccessPointId: organizations.efsAccessPointId })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);

      const now = new Date();
      const [inserted] = await tx
        .insert(e2eRuns)
        .values({
          ...values,
          orgId,
          status: "QUEUED",
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) {
        throw new HttpError(500, "Failed to insert e2e_runs row");
      }

      return { created: inserted, efsAccessPointId: orgRow?.efsAccessPointId ?? undefined };
    });
  }

  private async launchRun(
    orgId: string,
    runtime: ProjectRuntime,
    created: E2eRunRow,
    efsAccessPointId: string | undefined,
  ): Promise<E2eRunDetailDto> {
    const { config } = runtime;
    const base = this.ctx.deps.workerControlPlaneUrl;

    try {
      const spec = this.runSpecs.buildRunSpec(created, runtime, config);

      this.ctx.state.activeRunSpecs.set(created.id, spec);
      this.ctx.state.runMeta.set(created.id, {
        orgId,
        projectId: runtime.project.id,
        componentIds: created.componentIds,
      });

      const runToken = mintRunTokenForStage(
        {
          orgId,
          runId: created.id,
          taskId: created.id,
          projectId: runtime.project.id,
          stageId: "standalone-e2e",
          stageKind: "VERIFY_COMPONENT",
          runKind: "STANDALONE_E2E",
          runScope: "e2e",
          allowedBranch: null,
          ttlSec: Math.max(3600, created.timeoutSec + 600),
        },
        this.ctx.deps.runTokenSecret,
      );

      const handle = await this.ctx.deps.executionPlane.launch({
        orgId,
        ...(efsAccessPointId ? { efsAccessPointId } : {}),
        runId: created.id,
        taskId: created.id,
        projectId: runtime.project.id,
        projectSlug: runtime.project.slug,
        stageId: "standalone-e2e",
        stageKind: "VERIFY_COMPONENT",
        image: config.runtime.image,
        resources: config.runtime.resources,
        sidecars: config.runtime.sidecars,
        env: config.runtime.env,
        resolvedSecrets: spec.resolvedSecrets,
        runSpecUrl: `${base}/internal/runs/${created.id}/spec`,
        runToken,
      });

      const now = new Date();
      const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: "RUNNING",
            executionRef: handle.executionRef,
            startedAt: now,
            updatedAt: now,
          })
          .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, created.id), eq(e2eRuns.status, "QUEUED")))
          .returning(),
      );

      if (!updated) {
        // The run reached a terminal state while launch() was in flight (cancelled, or a fast worker
        // already completed). Keep that state, and make sure the execution is not left running.
        await this.ctx.deps.executionPlane.stop(handle.executionRef).catch(() => undefined);
        this.ctx.releaseRunState(created.id);
        return this.readModel.getRun(orgId, created.id);
      }

      return toDetailDto(updated, [], this.ctx.controlPlanePublicUrl, runtime.project.slug);
    } catch (err) {
      const msg = errorMessage(err);
      this.ctx.releaseRunState(created.id);
      await this.ctx.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .update(e2eRuns)
            .set({
              status: "FAILED",
              error: `Failed to launch E2E sandbox: ${msg}`,
              completedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(e2eRuns.orgId, orgId),
                eq(e2eRuns.id, created.id),
                inArray(e2eRuns.status, ["QUEUED", "RUNNING"]),
              ),
            ),
        )
        .catch(() => undefined);
      this.ctx.emitDone(created.id, "FAILED");
      throw err;
    }
  }
}

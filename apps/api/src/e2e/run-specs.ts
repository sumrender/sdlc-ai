import { eq } from "drizzle-orm";
import { RunSpecSchema, type ProjectConfigV3, type RunSpec } from "@sdlc-ai/shared";
import { e2eRuns, type E2eRunRow } from "../db/schema.js";
import { errorMessage } from "../errors.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { isUuid, parseSnapshotConfig } from "../pipeline/tasks.js";
import { isTerminalRunStatus, type E2eContext } from "./context.js";
import { buildE2eResolvedSecrets } from "./secrets.js";

/** Builds worker run specs and serves them, rebuilding from the row when the in-memory copy is gone. */
export class E2eRunSpecs {
  constructor(private readonly ctx: E2eContext) {}

  buildRunSpec(
    run: Pick<
      E2eRunRow,
      "id" | "ref" | "commitSha" | "pullRequestNumber" | "componentIds" | "capture" | "grep" | "specPaths" | "timeoutSec"
    >,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
  ): RunSpec {
    const base = this.ctx.deps.workerControlPlaneUrl;
    const owner = runtime.primaryRepo.owner;
    const repo = runtime.primaryRepo.repo;
    return RunSpecSchema.parse({
      runId: run.id,
      runKind: "STANDALONE_E2E",
      taskId: run.id,
      projectId: runtime.project.id,
      stageId: "standalone-e2e",
      stageKind: "VERIFY_COMPONENT",
      stageVisit: 1,
      attempt: 1,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.primaryRepo.defaultBranch,
        branchName: null,
        ref: run.ref,
        ...(run.commitSha ? { headSha: run.commitSha } : {}),
      },
      task: {
        title: `Standalone E2E (${run.ref})`,
        description: `Components: ${run.componentIds.join(", ")}`,
        pullRequestNumber: run.pullRequestNumber,
      },
      config,
      gitProxyUrl: `${base}/internal/proxy/git/${runtime.project.id}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      artifactUploadUrl: `${base}/internal/runs/${run.id}/artifacts`,
      logUrl: `${base}/internal/runs/${run.id}/logs`,
      completeUrl: `${base}/internal/runs/${run.id}/complete`,
      controlUrl: `${base}/internal/runs/${run.id}/control`,
      stateUrl: `${base}/internal/runs/${run.id}/state`,
      agentPrompt: null,
      resolvedSecrets: buildE2eResolvedSecrets(config, run.componentIds, runtime.secrets),
      componentIds: run.componentIds,
      commandGateCommands: [],
      verifyComponentId: null,
      e2eOptions: {
        componentIds: run.componentIds,
        capture: run.capture,
        grep: run.grep,
        specPaths: run.specPaths,
      },
      reviewerId: null,
      model: null,
      timeoutSec: run.timeoutSec,
    });
  }

  /**
   * Returns the spec for an active run. The in-memory copy is lost on an API restart, so for a run
   * that is still QUEUED/RUNNING the spec is rebuilt from its `e2e_runs` row (which stores the config
   * snapshot and every launch option) plus the project's current repo and secrets.
   */
  async getRunSpec(runId: string): Promise<RunSpec | null> {
    const cached = this.ctx.state.activeRunSpecs.get(runId);
    if (cached) return cached;
    if (!isUuid(runId)) return null;

    const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select().from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    if (!row || isTerminalRunStatus(row.status)) return null;

    const config = parseSnapshotConfig(row.configSnapshot);
    if (!config) return null;
    const runtime = await this.ctx.projectRuntimeOrNull(row.orgId, row.projectId, runId, "run spec rebuild");
    if (!runtime) return null;

    let spec: RunSpec;
    try {
      spec = this.buildRunSpec(row, runtime, config);
    } catch (err) {
      console.warn(`[e2e] failed to rebuild run spec for ${runId}: ${errorMessage(err)}`);
      return null;
    }
    // Another terminal path may have run while this was being rebuilt; do not resurrect its state.
    const [current] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select({ status: e2eRuns.status }).from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    if (!current || isTerminalRunStatus(current.status)) return null;
    this.ctx.state.activeRunSpecs.set(runId, spec);
    return spec;
  }
}

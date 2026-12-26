import type {
  E2eLogLine,
  E2eRunDetailDto,
  E2eRunSummaryDto,
  E2eTriggerSource,
  RunSpec,
  StartE2eRunInput,
  WorkerCompletePayload,
  WorkerControlResponse,
  WorkerLogBatch,
} from "@sdlc-ai/shared";
import type { E2eRunArtifactRow, E2eRunRow } from "../db/schema.js";
import type { Deps } from "../pipeline/deps.js";
import type { RecordArtifactInput } from "../routes/internal.js";
import { E2eContext, type E2eLogEvent, type EphemeralE2EServiceOptions } from "./context.js";
import { E2eReadModel } from "./read-model.js";
import { E2eRunArtifacts } from "./run-artifacts.js";
import { E2eRunLauncher } from "./run-launcher.js";
import { E2eRunLogs } from "./run-logs.js";
import { E2eRunReconciler } from "./run-reconciler.js";
import { E2eRunSettlement } from "./run-settlement.js";
import { E2eRunSpecs } from "./run-specs.js";

export { toE2eArtifactDto } from "./dto.js";
export { buildE2eResolvedSecrets } from "./secrets.js";
export type { E2eLogEvent, EphemeralE2EServiceOptions } from "./context.js";

/**
 * Standalone E2E runs in ephemeral sandboxes. Facade: each public method delegates to a collaborator in this
 * folder; they share one `E2eContext`, which owns all in-memory state.
 */
export class EphemeralE2EService {
  readonly deps: Deps;
  readonly controlPlanePublicUrl: string;
  private readonly ctx: E2eContext;
  private readonly readModel: E2eReadModel;
  private readonly runSpecs: E2eRunSpecs;
  private readonly logs: E2eRunLogs;
  private readonly artifacts: E2eRunArtifacts;
  private readonly launcher: E2eRunLauncher;
  private readonly settlement: E2eRunSettlement;
  private readonly reconciler: E2eRunReconciler;

  constructor(deps: Deps, options: EphemeralE2EServiceOptions = {}) {
    this.deps = deps;
    this.ctx = new E2eContext(deps, options);
    this.controlPlanePublicUrl = this.ctx.controlPlanePublicUrl;
    this.readModel = new E2eReadModel(this.ctx);
    this.runSpecs = new E2eRunSpecs(this.ctx);
    this.logs = new E2eRunLogs(this.ctx, this.readModel);
    this.artifacts = new E2eRunArtifacts(this.ctx);
    this.launcher = new E2eRunLauncher(this.ctx, this.readModel, this.runSpecs);
    this.settlement = new E2eRunSettlement(this.ctx, this.readModel, this.logs);
    this.reconciler = new E2eRunReconciler(this.ctx, this.logs);
  }

  isE2eRun(runId: string): Promise<boolean> {
    return this.ctx.isE2eRun(runId);
  }

  getRunSpec(runId: string): Promise<RunSpec | null> {
    return this.runSpecs.getRunSpec(runId);
  }

  getControl(runId: string): Promise<WorkerControlResponse | null> {
    return this.settlement.getControl(runId);
  }

  getSecretsForRun(orgId: string, projectId: string, runId: string): Promise<readonly string[] | null> {
    return this.logs.getSecretsForRun(orgId, projectId, runId);
  }

  startRun(
    orgId: string,
    projectIdOrSlug: string,
    input: StartE2eRunInput,
    triggerSource?: E2eTriggerSource,
  ): Promise<E2eRunDetailDto> {
    return this.launcher.startRun(orgId, projectIdOrSlug, input, triggerSource);
  }

  onLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    return this.logs.onLogs(runId, batch);
  }

  recordArtifact(input: RecordArtifactInput & { orgId: string }): Promise<void> {
    return this.artifacts.recordArtifact(input);
  }

  onComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    return this.settlement.onComplete(runId, payload);
  }

  cancelRun(orgId: string, runId: string, reason?: string): Promise<E2eRunDetailDto> {
    return this.settlement.cancelRun(orgId, runId, reason);
  }

  listRuns(orgId: string, projectIdOrSlug: string, limit?: number): Promise<E2eRunSummaryDto[]> {
    return this.readModel.listRuns(orgId, projectIdOrSlug, limit);
  }

  getRun(orgId: string, runId: string): Promise<E2eRunDetailDto> {
    return this.readModel.getRun(orgId, runId);
  }

  getArtifactRow(orgId: string, runId: string, artifactId: string): Promise<E2eRunArtifactRow> {
    return this.artifacts.getArtifactRow(orgId, runId, artifactId);
  }

  getLogsSnapshot(
    orgId: string,
    runId: string,
    maxLines?: number,
  ): Promise<{ status: E2eRunRow["status"]; lines: E2eLogLine[] }> {
    return this.logs.getLogsSnapshot(orgId, runId, maxLines);
  }

  subscribeLogs(runId: string, listener: (event: E2eLogEvent) => void): () => void {
    return this.logs.subscribeLogs(runId, listener);
  }

  stopRunsForProject(orgId: string, projectId: string, reason?: string): Promise<void> {
    return this.settlement.stopRunsForProject(orgId, projectId, reason);
  }

  reconcileRuns(): Promise<void> {
    return this.reconciler.reconcileRuns();
  }
}

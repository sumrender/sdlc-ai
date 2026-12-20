import type { RunSpec, WorkerCompletePayload, WorkerControlResponse, WorkerLogBatch } from "@sdlc-ai/shared";
import type { WorkflowService } from "../pipeline/workflow.js";

/**
 * Routes worker callbacks to whichever service owns the run: Preview runs, ephemeral E2E runs,
 * or Task (pipeline) runs. One instance is shared by the in-process `FakeExecutionPlane` wiring and
 * the `/internal/*` router so both resolve a run id the same way.
 */
export interface RunDispatcher {
  getRunSpec(runId: string): Promise<RunSpec | null>;
  onLogs(runId: string, batch: WorkerLogBatch): Promise<void>;
  onComplete(runId: string, payload: WorkerCompletePayload): Promise<void>;
  getRunControl(runId: string): Promise<WorkerControlResponse | null>;
}

export function createRunDispatcher(workflow: WorkflowService): RunDispatcher {
  return {
    getRunSpec: async (runId) =>
      (await workflow.getRunSpec(runId)) ??
      (await workflow.preview.getRunSpecForPreview(runId)) ??
      (await workflow.e2e.getRunSpec(runId)),
    onLogs: async (runId, batch) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewLogs(runId, batch)
        : (await workflow.e2e.isE2eRun(runId))
          ? workflow.e2e.onLogs(runId, batch)
          : workflow.onWorkerLogs(runId, batch),
    onComplete: async (runId, payload) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewComplete(runId, payload)
        : (await workflow.e2e.isE2eRun(runId))
          ? workflow.e2e.onComplete(runId, payload)
          : workflow.onWorkerComplete(runId, payload),
    getRunControl: async (runId) =>
      (await workflow.getWorkerControl(runId)) ??
      (await workflow.preview.getPreviewControl(runId)) ??
      (await workflow.e2e.getControl(runId)),
  };
}

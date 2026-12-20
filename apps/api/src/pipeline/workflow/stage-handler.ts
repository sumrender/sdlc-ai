import type { ProjectConfigV3, RunKind, StageConfig, WorkerCompletePayload } from "@sdlc-ai/shared";
import type { AgentRunRow, TaskRow, TestRunRow } from "../../db/schema.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";

/** Pipeline stage kinds a project config can declare (excludes the TODO / DONE system stages). */
export type PipelineStageKind = StageConfig["kind"];

export type StageConfigOf<K extends PipelineStageKind> = Extract<StageConfig, { kind: K }>;

interface RunCompletionBase<K extends PipelineStageKind> {
  task: TaskRow;
  runtime: ProjectRuntime;
  config: ProjectConfigV3;
  stage: StageConfigOf<K> & { kind: K };
  payload: WorkerCompletePayload;
}

/** A non-reviewer agent run that COMPLETED in a stage of kind `K` (after `AGENT_RUN_COMPLETED` was emitted). */
export interface AgentRunCompletion<K extends PipelineStageKind> extends RunCompletionBase<K> {
  run: AgentRunRow;
  runKind: RunKind;
}

/** A test run (verify / command gate) that finished in a stage of kind `K`. */
export interface TestRunCompletion<K extends PipelineStageKind> extends RunCompletionBase<K> {
  run: TestRunRow;
  /** COMPLETED with exit code 0. */
  passed: boolean;
}

/**
 * Runtime behaviour of one pipeline stage kind. Adding a stage kind means writing one handler and adding it
 * to the `StageHandlerRegistry` (plus its static traits in `STAGE_KIND_TRAITS`); both are exhaustive records,
 * so the compiler points at every place that needs the new kind.
 */
export interface StageHandler<K extends PipelineStageKind = PipelineStageKind> {
  readonly kind: K;
  /** Starts (or re-enters) the stage for a Task whose current stage is `stage`. */
  dispatch(task: TaskRow, runtime: ProjectRuntime, config: ProjectConfigV3, stage: StageConfigOf<K>): Promise<void>;
  /** Drives the stage forward after one of its agent runs completed successfully. */
  onAgentRunCompleted?(completion: AgentRunCompletion<K>): Promise<void>;
  /** Drives the stage forward after one of its test runs finished (passed or not). */
  onTestRunCompleted?(completion: TestRunCompletion<K>): Promise<void>;
}

export type StageHandlerRegistry = { readonly [K in PipelineStageKind]: StageHandler<K> };

/** Routes `stage` to the handler registered for its kind. */
export function dispatchToStageHandler<K extends PipelineStageKind>(
  registry: StageHandlerRegistry,
  task: TaskRow,
  runtime: ProjectRuntime,
  config: ProjectConfigV3,
  stage: StageConfigOf<K> & { kind: K },
): Promise<void> {
  const handler: StageHandler<K> = registry[stage.kind];
  return handler.dispatch(task, runtime, config, stage);
}

/** Hands a completed agent run to the handler of its stage, if that handler reacts to agent runs. */
export async function notifyAgentRunCompleted<K extends PipelineStageKind>(
  registry: StageHandlerRegistry,
  completion: AgentRunCompletion<K>,
): Promise<void> {
  const handler: StageHandler<K> = registry[completion.stage.kind];
  if (handler.onAgentRunCompleted) await handler.onAgentRunCompleted(completion);
}

/** Hands a finished test run to the handler of its stage, if that handler reacts to test runs. */
export async function notifyTestRunCompleted<K extends PipelineStageKind>(
  registry: StageHandlerRegistry,
  completion: TestRunCompletion<K>,
): Promise<void> {
  const handler: StageHandler<K> = registry[completion.stage.kind];
  if (handler.onTestRunCompleted) await handler.onTestRunCompleted(completion);
}

import {
  STAGE_KINDS,
  SYSTEM_STAGES,
  extractSecretRefs,
  type McpStageKind,
  type RunKind,
  type TaskStageKind,
} from "@sdlc-ai/shared";
import type { PipelineStageKind, StageConfigOf } from "./stage-handler.js";

/**
 * Static, per-stage-kind facts used by pure helpers (slot accounting, worker secret filtering). The runtime
 * behaviour of a stage lives in its `StageHandler`; both are exhaustive records keyed by stage kind.
 */
export interface StageKindTraits<K extends PipelineStageKind> {
  /** RUNNING / PAUSED Tasks in a stage of this kind hold an execution slot. */
  readonly holdsSlot: boolean;
  /** MCP stage whose local stdio servers a run of `runKind` in this stage is given, or null for none. */
  mcpStage(runKind: RunKind | undefined): McpStageKind | null;
  /** Secret refs contributed by the stage's own config (beyond runtime / component config). */
  stageSecretRefs(stage: StageConfigOf<K>): readonly string[];
}

const NO_SECRET_REFS: readonly string[] = [];

export const STAGE_KIND_TRAITS: { readonly [K in PipelineStageKind]: StageKindTraits<K> } = {
  PLANNING: { holdsSlot: true, mcpStage: () => "PLANNING", stageSecretRefs: () => NO_SECRET_REFS },
  DEVELOPMENT: { holdsSlot: true, mcpStage: () => "DEVELOPMENT", stageSecretRefs: () => NO_SECRET_REFS },
  VERIFY_COMPONENT: {
    holdsSlot: true,
    mcpStage: (runKind) => (runKind === "TEST_WRITER" ? "TEST_WRITER" : null),
    stageSecretRefs: () => NO_SECRET_REFS,
  },
  COMMAND_GATE: {
    holdsSlot: true,
    mcpStage: () => null,
    stageSecretRefs: (stage) => extractSecretRefs(stage.commands),
  },
  GITHUB_CHECKS: { holdsSlot: true, mcpStage: () => null, stageSecretRefs: () => NO_SECRET_REFS },
  AGENT_REVIEW: { holdsSlot: true, mcpStage: () => "AGENT_REVIEW", stageSecretRefs: () => NO_SECRET_REFS },
  HUMAN_REVIEW: { holdsSlot: true, mcpStage: () => null, stageSecretRefs: () => NO_SECRET_REFS },
  DEPLOY: { holdsSlot: false, mcpStage: () => null, stageSecretRefs: () => NO_SECRET_REFS },
};

/** Task stage kinds (system stages included) whose Tasks never hold an execution slot. */
export const NON_SLOT_STAGE_KINDS: readonly TaskStageKind[] = [
  ...SYSTEM_STAGES,
  ...STAGE_KINDS.filter((kind) => !STAGE_KIND_TRAITS[kind].holdsSlot),
];

export function stageSecretRefs<K extends PipelineStageKind>(stage: StageConfigOf<K> & { kind: K }): readonly string[] {
  const traits: StageKindTraits<K> = STAGE_KIND_TRAITS[stage.kind];
  return traits.stageSecretRefs(stage);
}

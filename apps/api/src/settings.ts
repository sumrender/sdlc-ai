import type { Env } from "./env.js";
import { resolvePreviewHostConfig, type PreviewHostConfig } from "./preview/tokens.js";

/**
 * Non-secret service configuration, grouped by the area that reads it and carried on `Deps`.
 * Never add keys, tokens or connection strings here: those are passed directly to their one consumer.
 */
export interface ServiceSettings {
  readonly controlPlaneUrl: string;
  /** Platform-wide model fallbacks for projects that do not pick their own. */
  readonly defaultModels: { readonly developer: string; readonly fast: string };
  readonly workflow: {
    readonly maxGlobalConcurrentTasks: number;
    readonly maxPausedRunMin: number;
    /** Worker image for projects whose config and runtime name none. */
    readonly sandboxImage: string;
  };
  readonly sandbox: { readonly mode: "persistent" | "oneshot"; readonly idleTimeoutSec: number };
  readonly preview: { readonly hostConfig: PreviewHostConfig; readonly maxConcurrentPreviews: number };
  readonly e2e: { readonly maxConcurrentRuns: number };
}

export function buildServiceSettings(env: Env): ServiceSettings {
  return {
    controlPlaneUrl: env.CONTROL_PLANE_URL,
    defaultModels: { developer: env.MODEL_DEVELOPER, fast: env.MODEL_FAST },
    workflow: {
      maxGlobalConcurrentTasks: env.MAX_GLOBAL_CONCURRENT_TASKS,
      maxPausedRunMin: env.MAX_PAUSED_RUN_MIN,
      sandboxImage: env.SANDBOX_IMAGE,
    },
    sandbox: { mode: env.TASK_SANDBOX_MODE, idleTimeoutSec: env.TASK_SANDBOX_IDLE_TIMEOUT_SEC },
    preview: { hostConfig: resolvePreviewHostConfig(env), maxConcurrentPreviews: env.MAX_CONCURRENT_PREVIEWS },
    e2e: { maxConcurrentRuns: env.MAX_CONCURRENT_E2E_RUNS },
  };
}

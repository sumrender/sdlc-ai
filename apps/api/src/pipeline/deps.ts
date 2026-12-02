import { db, type Db } from "../db/index.js";
import { env } from "../env.js";
import { bus, type EventBus } from "../events/bus.js";
import { createExecutionContext } from "../execution/factory.js";
import { resolveRunTokenSecret, type RunTokenSecret } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type { ArtifactStore, ExecutionPlane } from "../ports.js";

export interface Deps {
  db: Db;
  executionPlane: ExecutionPlane;
  artifacts: ArtifactStore;
  bus: EventBus;
  registry: ProjectRegistry;
  runTokenSecret: RunTokenSecret;
  workerControlPlaneUrl: string;
}

export const TIMEOUTS = {
  DEPLOYMENT: 15 * 60_000,
  RECONCILE_GRACE_MS: 15_000,
} as const;

export function createDeps(overrides: Partial<Deps> = {}): Deps {
  const resolvedDb = overrides.db ?? db;

  const context = createExecutionContext(env, resolvedDb, {
    executionPlane: overrides.executionPlane,
    artifacts: overrides.artifacts,
    workerControlPlaneUrl: overrides.workerControlPlaneUrl,
  });

  const fakePlane = context.executionPlane instanceof FakeExecutionPlane ? context.executionPlane : null;

  const registry =
    overrides.registry ??
    new ProjectRegistry({
      fakes: env.SDLC_FAKES,
      env,
      onFakeVcs: fakePlane ? (projectId, vcs) => fakePlane.registerVcs(projectId, vcs) : undefined,
    });

  const runTokenSecret =
    overrides.runTokenSecret ?? resolveRunTokenSecret(env.RUN_TOKEN_SECRET, env.SECRETS_ENCRYPTION_KEY);

  return {
    db: resolvedDb,
    executionPlane: context.executionPlane,
    artifacts: context.artifacts,
    bus: overrides.bus ?? bus,
    registry,
    runTokenSecret,
    workerControlPlaneUrl: context.workerControlPlaneUrl,
  };
}

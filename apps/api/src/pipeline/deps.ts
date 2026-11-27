import { createArtifactStore } from "../artifacts/store.js";
import { db, type Db } from "../db/index.js";
import { env, isDockerExecutionPlane } from "../env.js";
import { bus, type EventBus } from "../events/bus.js";
import { LocalDockerExecutor } from "../execution/local-docker.js";
import { resolveRunTokenSecret, type RunTokenSecret } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import type { InspectOctokitClient } from "../integrations/repo-inspector.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type { ArtifactStore, ExecutionPlane } from "../ports.js";
import { Octokit } from "octokit";

export interface Deps {
  db: Db;
  executionPlane: ExecutionPlane;
  artifacts: ArtifactStore;
  bus: EventBus;
  registry: ProjectRegistry;
  runTokenSecret: RunTokenSecret;
  workerControlPlaneUrl: string;
  createInspectClient?: (token?: string) => InspectOctokitClient;
}

export const TIMEOUTS = {
  DEPLOYMENT: 15 * 60_000,
  RECONCILE_GRACE_MS: 15_000,
} as const;

export function createDeps(overrides: Partial<Deps> = {}): Deps {
  const artifacts =
    overrides.artifacts ??
    createArtifactStore(
      env.S3_ARTIFACTS_BUCKET
        ? { kind: "s3", bucket: env.S3_ARTIFACTS_BUCKET, region: env.AWS_REGION }
        : { kind: "fs", dir: env.ARTIFACTS_DIR },
    );

  let executionPlane: ExecutionPlane;
  if (overrides.executionPlane) {
    executionPlane = overrides.executionPlane;
  } else if (env.SDLC_FAKES || env.EXECUTION_PLANE === "fake") {
    executionPlane = new FakeExecutionPlane();
  } else if (isDockerExecutionPlane(env.EXECUTION_PLANE)) {
    executionPlane = new LocalDockerExecutor({
      dockerBin: env.DOCKER_BIN,
      runtimeImage: env.RUNTIME_IMAGE,
    });
  } else {
    throw new Error(`Execution plane "${env.EXECUTION_PLANE}" is not configured in this build`);
  }

  const fakePlane = executionPlane instanceof FakeExecutionPlane ? executionPlane : null;

  const registry =
    overrides.registry ??
    new ProjectRegistry({
      fakes: env.SDLC_FAKES,
      env,
      onFakeVcs: fakePlane ? (projectId, vcs) => fakePlane.registerVcs(projectId, vcs) : undefined,
    });

  const runTokenSecret =
    overrides.runTokenSecret ?? resolveRunTokenSecret(env.RUN_TOKEN_SECRET, env.SECRETS_ENCRYPTION_KEY);

  const workerControlPlaneUrl =
    overrides.workerControlPlaneUrl ??
    env.WORKER_CONTROL_PLANE_URL ??
    (isDockerExecutionPlane(env.EXECUTION_PLANE) && !env.SDLC_FAKES
      ? `http://host.docker.internal:${env.PORT}`
      : `http://127.0.0.1:${env.PORT}`);

  const createInspectClient =
    overrides.createInspectClient ??
    ((token?: string): InspectOctokitClient => new Octokit(token ? { auth: token } : undefined));

  return {
    db: overrides.db ?? db,
    executionPlane,
    artifacts,
    bus: overrides.bus ?? bus,
    registry,
    runTokenSecret,
    workerControlPlaneUrl: workerControlPlaneUrl.replace(/\/+$/, ""),
    createInspectClient,
  };
}

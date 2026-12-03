import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { ECSClient } from "@aws-sdk/client-ecs";
import { z } from "zod";
import { createArtifactStore, type S3ClientLike } from "../artifacts/store.js";
import type { Db } from "../db/index.js";
import { isDockerExecutionPlane, type Env } from "../env.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import type { ArtifactStore, ExecutionPlane } from "../ports.js";
import { DrizzleTaskDefCache } from "./ecs-task-def-store.js";
import { EcsExecutor, type CloudWatchLogsClientLike, type EcsClientLike } from "./ecs.js";
import { LocalDockerExecutor } from "./local-docker.js";

/**
 * Single composition root for execution-plane backend selection and
 * backend-specific env validation. Adding a new executor (Kubernetes, Fly
 * Machines, …) touches only this file plus its adapter.
 */

export const EcsExecutionConfigSchema = z.object({
  ECS_CLUSTER: z.string().min(1),
  ECS_SUBNETS: z.string().min(1),
  ECS_SECURITY_GROUPS: z.string().min(1),
  ECS_TASK_EXECUTION_ROLE_ARN: z.string().min(1),
  ECS_TASK_ROLE_ARN: z.string().min(1),
  ECS_EFS_FILE_SYSTEM_ID: z.string().min(1),
  ECS_EFS_ACCESS_POINT_ID: z.string().min(1),
  ECS_LOG_GROUP: z.string().min(1),
  WORKER_CONTROL_PLANE_URL: z.string().min(1),
  S3_ARTIFACTS_BUCKET: z.string().min(1),
  AWS_REGION: z.string().min(1),
});

export type EcsExecutionConfig = z.infer<typeof EcsExecutionConfigSchema>;

export interface ExecutionContext {
  executionPlane: ExecutionPlane;
  artifacts: ArtifactStore;
  workerControlPlaneUrl: string;
}

function splitCsv(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function defaultWorkerControlPlaneUrl(env: Env): string {
  if (env.EXECUTION_PLANE === "ecs") {
    return env.WORKER_CONTROL_PLANE_URL ?? "http://api.sdlc.internal:3998";
  }
  if (isDockerExecutionPlane(env.EXECUTION_PLANE) && !env.SDLC_FAKES) {
    return `http://host.docker.internal:${env.PORT}`;
  }
  return `http://127.0.0.1:${env.PORT}`;
}

function createExecutionPlane(env: Env, db: Db): ExecutionPlane {
  if (env.SDLC_FAKES || env.EXECUTION_PLANE === "fake") {
    return new FakeExecutionPlane();
  }

  if (env.EXECUTION_PLANE === "ecs") {
    const parsed = EcsExecutionConfigSchema.safeParse(env);
    if (!parsed.success) {
      const missing = Object.entries(parsed.error.flatten().fieldErrors)
        .map(([key, messages]) => `${key} (${(messages ?? []).join(", ")})`)
        .join("; ");
      throw new Error(`EXECUTION_PLANE=ecs is missing required configuration: ${missing}`);
    }
    const config = parsed.data;
    return new EcsExecutor({
      client: new ECSClient({ region: config.AWS_REGION }) as unknown as EcsClientLike,
      logsClient: new CloudWatchLogsClient({ region: config.AWS_REGION }) as unknown as CloudWatchLogsClientLike,
      taskDefCache: new DrizzleTaskDefCache(db),
      cluster: config.ECS_CLUSTER,
      subnets: splitCsv(config.ECS_SUBNETS),
      securityGroups: splitCsv(config.ECS_SECURITY_GROUPS),
      assignPublicIp: env.ECS_ASSIGN_PUBLIC_IP,
      runtimeImage: env.RUNTIME_IMAGE,
      executionRoleArn: config.ECS_TASK_EXECUTION_ROLE_ARN,
      taskRoleArn: config.ECS_TASK_ROLE_ARN,
      logGroup: config.ECS_LOG_GROUP,
      efsFileSystemId: config.ECS_EFS_FILE_SYSTEM_ID,
      efsAccessPointId: config.ECS_EFS_ACCESS_POINT_ID,
      taskFamilyPrefix: env.ECS_TASK_FAMILY_PREFIX,
      cpuArchitecture: env.ECS_CPU_ARCHITECTURE,
      workerEphemeralStorageGiB: env.ECS_WORKER_EPHEMERAL_STORAGE_GIB,
      region: config.AWS_REGION,
    });
  }

  if (isDockerExecutionPlane(env.EXECUTION_PLANE)) {
    return new LocalDockerExecutor({
      dockerBin: env.DOCKER_BIN,
      runtimeImage: env.RUNTIME_IMAGE,
    });
  }

  throw new Error(`Execution plane "${env.EXECUTION_PLANE}" is not configured in this build`);
}

export function createExecutionContext(
  env: Env,
  db: Db,
  overrides: Partial<ExecutionContext> = {},
): ExecutionContext {
  const executionPlane = overrides.executionPlane ?? createExecutionPlane(env, db);

  const artifacts =
    overrides.artifacts ??
    createArtifactStore(
      env.S3_ARTIFACTS_BUCKET
        ? {
            kind: "s3",
            bucket: env.S3_ARTIFACTS_BUCKET,
            region: env.AWS_REGION,
            prefix: env.S3_ARTIFACTS_PREFIX,
          }
        : { kind: "fs", dir: env.ARTIFACTS_DIR },
    );

  const workerControlPlaneUrl = (
    overrides.workerControlPlaneUrl ?? defaultWorkerControlPlaneUrl(env)
  ).replace(/\/+$/, "");

  return { executionPlane, artifacts, workerControlPlaneUrl };
}

// Keep the S3 client type re-exported so callers do not reach into the store module.
export type { S3ClientLike };

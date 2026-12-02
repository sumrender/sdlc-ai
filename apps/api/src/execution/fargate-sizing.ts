import { createHash } from "node:crypto";
import type {
  ContainerDefinition,
  RegisterTaskDefinitionCommandInput,
  Volume,
} from "@aws-sdk/client-ecs";

/**
 * Pure, zero-I/O Fargate sizing and ECS task-definition shaping.
 *
 * Keeping CPU/RAM snap math and the Task Definition document out of the
 * executor makes it unit-testable without AWS or Docker.
 */

export type EcsCpuArchitecture = "X86_64" | "ARM64";

export interface EcsSidecarShape {
  name: string;
  image: string;
  command?: readonly string[];
  ports?: readonly number[];
}

export interface EcsTaskDefShape {
  runtimeImage: string;
  workerImage: string;
  cpu: string;
  memory: string;
  ephemeralStorageGiB: number;
  cpuArchitecture: EcsCpuArchitecture;
  sidecars: readonly EcsSidecarShape[];
  efsFileSystemId: string;
  efsAccessPointId: string;
  logGroup: string;
  region: string;
  executionRoleArn: string;
  taskRoleArn: string;
  previewPort?: number;
}

export interface FargateSizing {
  cpu: string;
  memory: string;
}

interface FargateRow {
  cpuUnits: number;
  minMem: number;
  maxMem: number;
  memStep: number;
}

/** Exact AWS Fargate CPU/memory matrix. */
const FARGATE_MATRIX: readonly FargateRow[] = [
  { cpuUnits: 256, minMem: 512, maxMem: 2048, memStep: 512 },
  { cpuUnits: 512, minMem: 1024, maxMem: 4096, memStep: 1024 },
  { cpuUnits: 1024, minMem: 2048, maxMem: 8192, memStep: 1024 },
  { cpuUnits: 2048, minMem: 4096, maxMem: 16384, memStep: 1024 },
  { cpuUnits: 4096, minMem: 8192, maxMem: 30720, memStep: 1024 },
  { cpuUnits: 8192, minMem: 16384, maxMem: 61440, memStep: 4096 },
  { cpuUnits: 16384, minMem: 32768, maxMem: 122880, memStep: 8192 },
];

/**
 * Smallest Fargate (cpu, memory) pair that satisfies `cpuVcpu` and `memoryMb`.
 * Automatically bumps combinations that overflow a CPU tier (e.g. 4 vCPU /
 * 32,768 MiB → 8 vCPU / 32,768 MiB).
 */
export function snapToFargateSizing(cpuVcpu: number, memoryMb: number): FargateSizing {
  const requiredCpu = Math.max(256, Math.ceil(cpuVcpu * 1024));
  const requiredMem = Math.max(0, Math.ceil(memoryMb));

  for (const row of FARGATE_MATRIX) {
    if (row.cpuUnits < requiredCpu) continue;
    if (row.maxMem < requiredMem) continue;
    const stepped = Math.ceil(requiredMem / row.memStep) * row.memStep;
    const memory = Math.min(row.maxMem, Math.max(row.minMem, stepped));
    return { cpu: String(row.cpuUnits), memory: String(memory) };
  }

  throw new Error(
    `Resource request ${cpuVcpu} vCPU / ${memoryMb} MiB exceeds the AWS Fargate maximum (16 vCPU / 122,880 MiB)`,
  );
}

/**
 * Stable SHA-256 over the task-definition shape. Secrets and run tokens are
 * never part of this structure, only immutable task shape fields.
 */
export function computeTaskDefShapeHash(shape: EcsTaskDefShape): string {
  const canonical = {
    schemaVersion: "v2",
    runtimeImage: shape.runtimeImage,
    workerImage: shape.workerImage,
    cpu: shape.cpu,
    memory: shape.memory,
    ephemeralStorageGiB: shape.ephemeralStorageGiB,
    cpuArchitecture: shape.cpuArchitecture,
    sidecars: shape.sidecars.map((sidecar) => ({
      name: sidecar.name,
      image: sidecar.image,
      command: sidecar.command ? [...sidecar.command] : [],
      ports: sidecar.ports ? [...sidecar.ports] : [],
    })),
    efsFileSystemId: shape.efsFileSystemId,
    efsAccessPointId: shape.efsAccessPointId,
    logGroup: shape.logGroup,
    region: shape.region,
    executionRoleArn: shape.executionRoleArn,
    taskRoleArn: shape.taskRoleArn,
    ...(shape.previewPort !== undefined ? { previewPort: shape.previewPort } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function buildRegisterTaskDefInput(
  family: string,
  shape: EcsTaskDefShape,
): RegisterTaskDefinitionCommandInput {
  const logConfiguration = (prefix: string) => ({
    logDriver: "awslogs" as const,
    options: {
      "awslogs-region": shape.region,
      "awslogs-group": shape.logGroup,
      "awslogs-stream-prefix": prefix,
    },
  });

  const volumes: Volume[] = [
    { name: "sdlc-runtime" },
    {
      name: "project-cache",
      efsVolumeConfiguration: {
        fileSystemId: shape.efsFileSystemId,
        transitEncryption: "ENABLED",
        authorizationConfig: {
          accessPointId: shape.efsAccessPointId,
          iam: "ENABLED",
        },
      },
    },
  ];

  const containerDefinitions: ContainerDefinition[] = [
    {
      name: "sdlc-runtime-init",
      image: shape.runtimeImage,
      user: "0",
      essential: false,
      entryPoint: ["/bin/sh", "-c"],
      command: ["cp -a /opt/sdlc-runtime/. /target/"],
      mountPoints: [{ sourceVolume: "sdlc-runtime", containerPath: "/target", readOnly: false }],
      logConfiguration: logConfiguration("init"),
    },
    {
      name: "worker",
      image: shape.workerImage,
      user: "0",
      essential: true,
      linuxParameters: { initProcessEnabled: true },
      entryPoint: ["/bin/sh"],
      command: ["/opt/sdlc-runtime/bin/bootstrap"],
      ...(shape.previewPort !== undefined
        ? { portMappings: [{ containerPort: shape.previewPort, protocol: "tcp" as const }] }
        : {}),
      dependsOn: [{ containerName: "sdlc-runtime-init", condition: "SUCCESS" }],
      mountPoints: [
        { sourceVolume: "sdlc-runtime", containerPath: "/opt/sdlc-runtime", readOnly: true },
        { sourceVolume: "project-cache", containerPath: "/mnt/sdlc-cache", readOnly: false },
      ],
      logConfiguration: logConfiguration("worker"),
    },
    ...shape.sidecars.map<ContainerDefinition>((sidecar) => ({
      name: `sc-${sidecar.name}`,
      image: sidecar.image,
      essential: false,
      ...(sidecar.command && sidecar.command.length > 0 ? { command: [...sidecar.command] } : {}),
      portMappings: (sidecar.ports ?? []).map((port) => ({ containerPort: port, protocol: "tcp" as const })),
      logConfiguration: logConfiguration(`sc-${sidecar.name}`),
    })),
  ];

  return {
    family,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: shape.cpu,
    memory: shape.memory,
    ephemeralStorage: { sizeInGiB: shape.ephemeralStorageGiB },
    runtimePlatform: {
      cpuArchitecture: shape.cpuArchitecture,
      operatingSystemFamily: "LINUX",
    },
    executionRoleArn: shape.executionRoleArn,
    taskRoleArn: shape.taskRoleArn,
    volumes,
    containerDefinitions,
  };
}

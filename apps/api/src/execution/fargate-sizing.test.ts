import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRegisterTaskDefInput,
  computeTaskDefShapeHash,
  snapToFargateSizing,
  type EcsTaskDefShape,
} from "./fargate-sizing.js";

describe("snapToFargateSizing", () => {
  it("snaps small requests up to the nearest valid Fargate pair", () => {
    assert.deepEqual(snapToFargateSizing(0.1, 128), { cpu: "256", memory: "512" });
    assert.deepEqual(snapToFargateSizing(0.25, 700), { cpu: "256", memory: "1024" });
    assert.deepEqual(snapToFargateSizing(0.5, 1024), { cpu: "512", memory: "1024" });
    assert.deepEqual(snapToFargateSizing(1, 3072), { cpu: "1024", memory: "3072" });
  });

  it("bumps to a larger CPU tier when memory exceeds the tier maximum", () => {
    assert.deepEqual(snapToFargateSizing(4, 32768), { cpu: "8192", memory: "32768" });
    assert.deepEqual(snapToFargateSizing(8, 65536), { cpu: "16384", memory: "65536" });
  });

  it("rejects requests beyond the Fargate maximum", () => {
    assert.throws(() => snapToFargateSizing(16, 200_000), /exceeds the AWS Fargate maximum/);
  });
});

function makeShape(overrides: Partial<EcsTaskDefShape> = {}): EcsTaskDefShape {
  return {
    runtimeImage: "ecr/runtime:1",
    workerImage: "node:22",
    cpu: "512",
    memory: "1024",
    ephemeralStorageGiB: 50,
    cpuArchitecture: "X86_64",
    sidecars: [{ name: "postgres", image: "postgres:16", ports: [5432] }],
    efsFileSystemId: "fs-1",
    efsAccessPointId: "fsap-1",
    logGroup: "/ecs/workers",
    region: "ap-south-1",
    executionRoleArn: "arn:exec",
    taskRoleArn: "arn:task",
    ...overrides,
  };
}

describe("computeTaskDefShapeHash", () => {
  it("is stable regardless of object key construction order", () => {
    assert.equal(computeTaskDefShapeHash(makeShape()), computeTaskDefShapeHash(makeShape()));
  });

  it("changes when any immutable shape field changes", () => {
    const base = computeTaskDefShapeHash(makeShape());
    assert.notEqual(base, computeTaskDefShapeHash(makeShape({ workerImage: "node:24" })));
    assert.notEqual(base, computeTaskDefShapeHash(makeShape({ memory: "2048" })));
    assert.notEqual(base, computeTaskDefShapeHash(makeShape({ efsAccessPointId: "fsap-2" })));
    assert.notEqual(base, computeTaskDefShapeHash(makeShape({ previewPort: 18080 })));
  });
});

describe("buildRegisterTaskDefInput", () => {
  it("adds worker portMappings when previewPort is set", () => {
    const input = buildRegisterTaskDefInput("sdlc-worker-preview", makeShape({ previewPort: 18080 }));
    const worker = (input.containerDefinitions ?? []).find((c) => c.name === "worker");
    assert.deepEqual(worker?.portMappings, [{ containerPort: 18080, protocol: "tcp" }]);
  });
  it("builds the init -> worker -> sidecar definition with EFS and awslogs", () => {
    const input = buildRegisterTaskDefInput("sdlc-worker-abc", makeShape());
    assert.equal(input.family, "sdlc-worker-abc");
    assert.equal(input.networkMode, "awsvpc");
    assert.deepEqual(input.requiresCompatibilities, ["FARGATE"]);
    assert.deepEqual(input.ephemeralStorage, { sizeInGiB: 50 });
    assert.deepEqual(input.runtimePlatform, { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" });

    const volumes = input.volumes ?? [];
    assert.equal(volumes[0]?.name, "sdlc-runtime");
    assert.equal(volumes[1]?.efsVolumeConfiguration?.fileSystemId, "fs-1");
    assert.equal(volumes[1]?.efsVolumeConfiguration?.transitEncryption, "ENABLED");
    assert.equal(volumes[1]?.efsVolumeConfiguration?.authorizationConfig?.accessPointId, "fsap-1");
    assert.equal(volumes[1]?.efsVolumeConfiguration?.authorizationConfig?.iam, "ENABLED");

    const containers = input.containerDefinitions ?? [];
    assert.deepEqual(
      containers.map((c) => c.name),
      ["sdlc-runtime-init", "worker", "sc-postgres"],
    );

    const init = containers[0];
    assert.equal(init?.essential, false);
    assert.equal(init?.user, "0");
    assert.deepEqual(init?.command, ["cp -a /opt/sdlc-runtime/. /target/"]);

    const worker = containers[1];
    assert.equal(worker?.essential, true);
    assert.equal(worker?.linuxParameters?.initProcessEnabled, true);
    assert.deepEqual(worker?.command, ["/opt/sdlc-runtime/bin/bootstrap"]);
    assert.deepEqual(worker?.dependsOn, [{ containerName: "sdlc-runtime-init", condition: "SUCCESS" }]);
    assert.deepEqual(worker?.mountPoints, [
      { sourceVolume: "sdlc-runtime", containerPath: "/opt/sdlc-runtime", readOnly: true },
      { sourceVolume: "project-cache", containerPath: "/mnt/sdlc-cache", readOnly: false },
    ]);

    const sidecar = containers[2];
    assert.deepEqual(sidecar?.portMappings, [{ containerPort: 5432, protocol: "tcp" }]);
    assert.equal(
      sidecar?.logConfiguration?.options?.["awslogs-stream-prefix"],
      "sc-postgres",
    );
  });

  it("never embeds secrets in the task definition shape", () => {
    const input = buildRegisterTaskDefInput("family", makeShape());
    const serialized = JSON.stringify(input);
    assert.ok(!serialized.includes("SDLC_RUN_TOKEN"));
    assert.ok(!serialized.includes("SECRET"));
  });
});

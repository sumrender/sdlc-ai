import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  DescribeTasksCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { SandboxError } from "../errors.js";
import type { LaunchRunRequest, SidecarLogLine } from "../ports.js";
import type { TaskDefCache, TaskDefCacheRow } from "./ecs-task-def-store.js";
import {
  EcsExecutor,
  parsePrefixedServiceLogLine,
  type CloudWatchLogsClientLike,
  type EcsClientLike,
} from "./ecs.js";

class InMemoryTaskDefCache implements TaskDefCache {
  readonly rows = new Map<string, TaskDefCacheRow>();
  readonly deleted: string[] = [];

  async findByShapeHash(shapeHash: string): Promise<TaskDefCacheRow | null> {
    return this.rows.get(shapeHash) ?? null;
  }

  async upsert(row: { shapeHash: string; family: string; arn: string }): Promise<void> {
    this.rows.set(row.shapeHash, { family: row.family, arn: row.arn });
  }

  async evict(shapeHash: string): Promise<void> {
    this.deleted.push(shapeHash);
    this.rows.delete(shapeHash);
  }
}

interface FakeEcsOptions {
  runTaskFailures?: Array<{ reason: string }>;
  failFirstRunWithInactiveTaskDef?: boolean;
  omitTaskDefinitionArn?: boolean;
  describeTasks?: unknown[];
  listTaskArns?: string[];
  describeByArn?: Record<string, unknown>;
}

class FakeEcs implements EcsClientLike {
  readonly calls: string[] = [];
  readonly inputs: Array<{ command: string; input: Record<string, unknown> }> = [];
  private registerCount = 0;
  private runAttempts = 0;

  constructor(private readonly options: FakeEcsOptions = {}) {}

  async send(command: object): Promise<unknown> {
    const input = (command as { input: Record<string, unknown> }).input;

    if (command instanceof RegisterTaskDefinitionCommand) {
      this.registerCount += 1;
      this.calls.push("register");
      this.inputs.push({ command: "register", input });
      return {
        taskDefinition: this.options.omitTaskDefinitionArn
          ? { family: input.family }
          : { taskDefinitionArn: `arn:task-def/${this.registerCount}`, family: input.family },
      };
    }
    if (command instanceof RunTaskCommand) {
      this.runAttempts += 1;
      this.calls.push("run");
      this.inputs.push({ command: "run", input });
      if (this.options.failFirstRunWithInactiveTaskDef && this.runAttempts === 1) {
        const err = Object.assign(new Error("TaskDefinition is inactive"), { name: "ClientException" });
        throw err;
      }
      return {
        tasks: [{ taskArn: "arn:task/abc" }],
        failures: this.options.runTaskFailures ?? [],
      };
    }
    if (command instanceof DescribeTasksCommand) {
      this.calls.push("describe");
      this.inputs.push({ command: "describe", input });
      const tasks = input.tasks as string[];
      if (this.options.describeByArn) {
        return { tasks: tasks.map((arn) => this.options.describeByArn?.[arn]).filter(Boolean) };
      }
      return { tasks: this.options.describeTasks ?? [] };
    }
    if (command instanceof ListTasksCommand) {
      this.calls.push("list");
      this.inputs.push({ command: "list", input });
      return { taskArns: this.options.listTaskArns ?? [] };
    }
    if (command instanceof StopTaskCommand) {
      this.calls.push("stop");
      this.inputs.push({ command: "stop", input });
      return {};
    }
    throw new Error("unexpected command");
  }
}

function makeExecutor(
  client: EcsClientLike,
  cache = new InMemoryTaskDefCache(),
  extras?: {
    logsClient?: CloudWatchLogsClientLike;
    sidecarLogPollMs?: number;
    efsAccessPointManager?: { ensureOrgAccessPoint: (orgId: string) => Promise<string> };
  },
) {
  return new EcsExecutor({
    client,
    logsClient: extras?.logsClient,
    sidecarLogPollMs: extras?.sidecarLogPollMs,
    taskDefCache: cache,
    cluster: "sdlc-cluster",
    subnets: ["subnet-1", "subnet-2"],
    securityGroups: ["sg-worker"],
    assignPublicIp: true,
    runtimeImage: "ecr/runtime:1",
    executionRoleArn: "arn:exec",
    taskRoleArn: "arn:task",
    logGroup: "/ecs/workers",
    efsFileSystemId: "fs-1",
    efsAccessPointManager: extras?.efsAccessPointManager ?? {
      ensureOrgAccessPoint: async (orgId: string) => `fsap-${orgId.slice(0, 8)}`,
    },
    taskFamilyPrefix: "sdlc-worker",
    cpuArchitecture: "X86_64",
    workerEphemeralStorageGiB: 50,
    region: "ap-south-1",
  });
}

function makeRequest(overrides: Partial<LaunchRunRequest> = {}): LaunchRunRequest {
  return {
    orgId: "11111111-1111-4111-8111-111111111111",
    runId: "run-1",
    taskId: "task-1",
    projectId: "project-1",
    projectSlug: "demo-app",
    stageId: "stage-1",
    stageKind: "DEVELOPMENT",
    image: "node:22",
    resources: { cpu: 0.5, memoryMb: 1024 },
    sidecars: [{ name: "postgres", image: "postgres:16", ports: [5432], env: { PGPASSWORD: "pw" }, readyTimeoutSec: 60 }],
    env: {},
    resolvedSecrets: {},
    runSpecUrl: "http://api.internal/internal/runs/run-1/spec",
    runToken: "token",
    ...overrides,
  };
}

describe("EcsExecutor", () => {
  // The executor's poll sleeps are unref'd (correct in production, where the HTTP
  // server keeps the process alive). Hold the event loop open for the tests.
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  before(() => {
    keepAlive = setInterval(() => undefined, 1_000);
  });
  after(() => {
    if (keepAlive) clearInterval(keepAlive);
  });

  it("advertises restart-surviving capabilities", () => {
    const executor = makeExecutor(new FakeEcs());
    assert.equal(executor.kind, "ecs");
    assert.equal(executor.capabilities.survivesApiRestart, true);
    assert.equal(executor.capabilities.reconcileGraceMs, 45_000);
  });

  it("registers a task definition, runs it, and reuses the cache for the same shape", async () => {
    const client = new FakeEcs();
    const cache = new InMemoryTaskDefCache();
    const executor = makeExecutor(client, cache);

    const first = await executor.launch(makeRequest());
    assert.deepEqual(first, { executionRef: "arn:task/abc" });

    const second = await executor.launch(makeRequest({ runId: "run-2", taskId: "task-2" }));
    assert.deepEqual(second, { executionRef: "arn:task/abc" });

    assert.equal(client.calls.filter((c) => c === "register").length, 1);
    assert.equal(client.calls.filter((c) => c === "run").length, 2);
    assert.equal(cache.rows.size, 1);

    const run = client.inputs.find((entry) => entry.command === "run");
    assert.equal(run?.input.launchType, "FARGATE");
    assert.equal(run?.input.cluster, "sdlc-cluster");
    const overrides = run?.input.overrides as {
      containerOverrides: Array<{ name: string; environment: Array<{ name: string; value: string }> }>;
    };
    const worker = overrides.containerOverrides.find((c) => c.name === "worker");
    const env = Object.fromEntries(worker?.environment.map((e) => [e.name, e.value]) ?? []);
    assert.equal(env.SDLC_CACHE_ROOT, "/mnt/sdlc-cache/demo-app");
    assert.equal(env.SDLC_SIDECAR_HOSTS, "postgres");
    assert.equal(env.SDLC_RUN_TOKEN, "token");

    const sidecar = overrides.containerOverrides.find((c) => c.name === "sc-postgres");
    assert.deepEqual(sidecar?.environment, [{ name: "PGPASSWORD", value: "pw" }]);

    const tags = run?.input.tags as Array<{ key: string; value: string }>;
    assert.equal(tags.find((t) => t.key === "sdlc:managed")?.value, "true");
    assert.equal(tags.find((t) => t.key === "sdlc:org-id")?.value, "11111111-1111-4111-8111-111111111111");
    assert.equal(tags.find((t) => t.key === "sdlc:run-id")?.value, "run-1");

    const reg = client.inputs.find((entry) => entry.command === "register");
    assert.match(String(reg?.input.family), /^sdlc-worker-11111111-[0-9a-f]{8}$/);
  });

  it("uses req.efsAccessPointId directly or falls back to efsAccessPointManager, and throws if missing", async () => {
    const client = new FakeEcs();
    let ensuredFor: string[] = [];
    const executor = makeExecutor(client, new InMemoryTaskDefCache(), {
      efsAccessPointManager: {
        ensureOrgAccessPoint: async (orgId) => {
          ensuredFor.push(orgId);
          return "fsap-managed-1";
        },
      },
    });

    await executor.launch(makeRequest({ efsAccessPointId: "fsap-explicit-9" }));
    assert.deepEqual(ensuredFor, []);
    const regExplicit = client.inputs.find((entry) => entry.command === "register");
    const volsExplicit = regExplicit?.input.volumes as Array<{
      efsVolumeConfiguration?: { authorizationConfig?: { accessPointId?: string } };
    }>;
    assert.equal(volsExplicit?.[1]?.efsVolumeConfiguration?.authorizationConfig?.accessPointId, "fsap-explicit-9");

    await executor.launch(
      makeRequest({ orgId: "22222222-2222-4222-8222-222222222222", runId: "run-org-b" }),
    );
    assert.deepEqual(ensuredFor, ["22222222-2222-4222-8222-222222222222"]);

    const noApExecutor = new EcsExecutor({
      client: new FakeEcs(),
      taskDefCache: new InMemoryTaskDefCache(),
      cluster: "sdlc-cluster",
      subnets: ["subnet-1"],
      securityGroups: ["sg-1"],
      assignPublicIp: true,
      runtimeImage: "ecr/runtime:1",
      executionRoleArn: "arn:exec",
      taskRoleArn: "arn:task",
      logGroup: "/ecs/workers",
      efsFileSystemId: "fs-1",
      taskFamilyPrefix: "sdlc-worker",
      cpuArchitecture: "X86_64",
      workerEphemeralStorageGiB: 50,
      region: "ap-south-1",
    });
    await assert.rejects(() => noApExecutor.launch(makeRequest()), /Missing EFS access point ID/);
  });

  it("throws when RunTask reports failures", async () => {
    const client = new FakeEcs({ runTaskFailures: [{ reason: "RESOURCE:MEMORY" }] });
    const executor = makeExecutor(client);
    await assert.rejects(() => executor.launch(makeRequest()), SandboxError);
  });

  it("evicts cached task definition and re-registers once when RunTask rejects an inactive task definition", async () => {
    const seedClient = new FakeEcs();
    const cache = new InMemoryTaskDefCache();
    await makeExecutor(seedClient, cache).launch(makeRequest());
    assert.equal(cache.rows.size, 1);

    const staleClient = new FakeEcs({ failFirstRunWithInactiveTaskDef: true });
    const handle = await makeExecutor(staleClient, cache).launch(makeRequest({ runId: "run-2" }));

    assert.deepEqual(handle, { executionRef: "arn:task/abc" });
    assert.equal(cache.deleted.length, 1);
    assert.equal(staleClient.calls.filter((c) => c === "register").length, 1);
    assert.equal(staleClient.calls.filter((c) => c === "run").length, 2);
  });

  it("throws SandboxError if RegisterTaskDefinition returns no taskDefinitionArn", async () => {
    const client = new FakeEcs({ omitTaskDefinitionArn: true });
    const executor = makeExecutor(client);
    await assert.rejects(() => executor.launch(makeRequest()), /no task definition ARN/);
  });

  it("reports RUNNING for non-stopped tasks and EXITED with worker reason otherwise", async () => {
    const running = makeExecutor(
      new FakeEcs({ describeTasks: [{ taskArn: "arn:task/abc", lastStatus: "RUNNING" }] }),
    );
    assert.deepEqual(await running.inspect("arn:task/abc"), { state: "RUNNING", exitCode: null, error: null });

    const stopped = makeExecutor(
      new FakeEcs({
        describeTasks: [
          {
            taskArn: "arn:task/abc",
            lastStatus: "STOPPED",
            stoppedReason: "Essential container in task exited",
            containers: [
              { name: "worker", exitCode: 1, reason: "bootstrap failed" },
              { name: "sdlc-runtime-init", exitCode: 0 },
            ],
          },
        ],
      }),
    );
    const status = await stopped.inspect("arn:task/abc");
    assert.equal(status.state, "EXITED");
    assert.equal(status.exitCode, 1);
    assert.match(status.error ?? "", /bootstrap failed/);
  });

  it("returns MISSING when the task has disappeared", async () => {
    const executor = makeExecutor(new FakeEcs({ describeTasks: [] }));
    assert.deepEqual(await executor.inspect("arn:task/gone"), { state: "MISSING" });
  });

  it("sweeps only managed, non-service, old orphan tasks", async () => {
    const old = new Date(Date.now() - 5 * 60_000).toISOString();
    const fresh = new Date().toISOString();
    const client = new FakeEcs({
      listTaskArns: ["arn:orphan", "arn:active", "arn:service", "arn:unmanaged", "arn:fresh"],
      describeByArn: {
        "arn:orphan": {
          taskArn: "arn:orphan",
          group: "family:sdlc-worker",
          createdAt: old,
          tags: [
            { key: "sdlc:managed", value: "true" },
            { key: "sdlc:run-id", value: "run-orphan" },
          ],
        },
        "arn:active": {
          taskArn: "arn:active",
          group: "family:sdlc-worker",
          createdAt: old,
          tags: [
            { key: "sdlc:managed", value: "true" },
            { key: "sdlc:run-id", value: "run-active" },
          ],
        },
        "arn:service": {
          taskArn: "arn:service",
          group: "service:sdlc-api",
          createdAt: old,
          tags: [{ key: "sdlc:managed", value: "true" }],
        },
        "arn:unmanaged": {
          taskArn: "arn:unmanaged",
          group: "family:other",
          createdAt: old,
          tags: [{ key: "sdlc:managed", value: "false" }],
        },
        "arn:fresh": {
          taskArn: "arn:fresh",
          group: "family:sdlc-worker",
          createdAt: fresh,
          tags: [{ key: "sdlc:managed", value: "true" }],
        },
      },
    });

    await makeExecutor(client).sweepOrphans(new Set(["arn:active"]));

    const stopped = client.inputs.filter((entry) => entry.command === "stop").map((entry) => entry.input.task);
    assert.deepEqual(stopped, ["arn:orphan"]);
  });

  it("resolves preview ENI private IPv4 endpoint for RUNNING ECS tasks and null when stopped", async () => {
    const running = makeExecutor(
      new FakeEcs({
        describeTasks: [
          {
            taskArn: "arn:task/prev-1",
            lastStatus: "RUNNING",
            attachments: [
              {
                type: "ElasticNetworkInterface",
                details: [{ name: "privateIPv4Address", value: "10.42.1.44" }],
              },
            ],
          },
        ],
      }),
    );
    assert.deepEqual(await running.resolvePreviewEndpoint("arn:task/prev-1", 18080), {
      host: "10.42.1.44",
      port: 18080,
    });

    const stopped = makeExecutor(
      new FakeEcs({
        describeTasks: [{ taskArn: "arn:task/prev-1", lastStatus: "STOPPED" }],
      }),
    );
    assert.equal(await stopped.resolvePreviewEndpoint("arn:task/prev-1", 18080), null);
  });

  it("polls CloudWatch GetLogEvents for sc-<name> sidecars, tolerates missing streams, tracks nextForwardToken, and stops on abort", async () => {
    const requests: Array<{
      logGroupName?: string;
      logStreamName?: string;
      nextToken?: string;
      startFromHead?: boolean;
    }> = [];
    let callCount = 0;

    const logsClient: CloudWatchLogsClientLike = {
      async send(command: object) {
        assert.ok(command instanceof GetLogEventsCommand);
        const input = command.input;
        requests.push({
          logGroupName: input.logGroupName,
          logStreamName: input.logStreamName,
          nextToken: input.nextToken,
          startFromHead: input.startFromHead,
        });
        callCount += 1;
        if (callCount === 1) {
          throw Object.assign(new Error("Log stream not created yet"), { name: "ResourceNotFoundException" });
        }
        if (callCount === 2) {
          return {
            events: [{ timestamp: 1_733_220_000_000, message: "postgres starting" }],
            nextForwardToken: "tok-2",
          };
        }
        if (callCount === 3) {
          return {
            events: [{ timestamp: 1_733_220_001_000, message: "database system is ready" }],
            nextForwardToken: "tok-3",
          };
        }
        return { events: [], nextForwardToken: "tok-3" };
      },
    };

    const executor = makeExecutor(new FakeEcs(), undefined, { logsClient, sidecarLogPollMs: 5 });
    const lines: SidecarLogLine[] = [];
    const ac = new AbortController();

    const done = executor.streamSidecarLogs({
      runId: "run-1",
      executionRef: "arn:aws:ecs:ap-south-1:123456789:task/sdlc-cluster/task-xyz-99",
      sidecars: ["postgres"],
      signal: ac.signal,
      onLine: (entry) => {
        lines.push(entry);
        if (lines.length === 2) {
          ac.abort();
        }
      },
    });

    await done;

    assert.ok(requests.length >= 3);
    assert.deepEqual(requests[0], {
      logGroupName: "/ecs/workers",
      logStreamName: "sc-postgres/sc-postgres/task-xyz-99",
      nextToken: undefined,
      startFromHead: false,
    });
    assert.deepEqual(requests[1], {
      logGroupName: "/ecs/workers",
      logStreamName: "sc-postgres/sc-postgres/task-xyz-99",
      nextToken: undefined,
      startFromHead: false,
    });
    assert.deepEqual(requests[2], {
      logGroupName: "/ecs/workers",
      logStreamName: "sc-postgres/sc-postgres/task-xyz-99",
      nextToken: "tok-2",
      startFromHead: true,
    });
    assert.deepEqual(lines, [
      {
        service: "postgres",
        stream: "stdout",
        line: "postgres starting",
        at: new Date(1_733_220_000_000).toISOString(),
      },
      {
        service: "postgres",
        stream: "stdout",
        line: "database system is ready",
        at: new Date(1_733_220_001_000).toISOString(),
      },
    ]);
  });

  it("parsePrefixedServiceLogLine keeps configured services and drops internal or untagged lines", () => {
    const allowed = new Set(["backend", "frontend"]);
    assert.deepEqual(parsePrefixedServiceLogLine("[backend] Listening on 8080", allowed), {
      service: "backend",
      line: "Listening on 8080",
    });
    assert.deepEqual(parsePrefixedServiceLogLine("[frontend]Compiled successfully", allowed), {
      service: "frontend",
      line: "Compiled successfully",
    });
    assert.equal(parsePrefixedServiceLogLine("[worker-agent] internal flush", allowed), null);
    assert.equal(parsePrefixedServiceLogLine("npm warn deprecated foo@1.0.0", allowed), null);
  });

  it("readPreviewLogsSnapshot reads worker service lines and sidecar lines from CloudWatch chronologically", async () => {
    const requestedStreams: string[] = [];
    const logsClient: CloudWatchLogsClientLike = {
      async send(command: object) {
        assert.ok(command instanceof GetLogEventsCommand);
        const stream = command.input.logStreamName ?? "";
        requestedStreams.push(stream);
        if (stream === "worker/worker/task-snap-1") {
          return {
            events: [
              { timestamp: 1_733_220_001_000, message: "[worker-agent] cloning repo" },
              { timestamp: 1_733_220_003_000, message: "[backend] Now listening on http://0.0.0.0:8080" },
              { timestamp: 1_733_220_005_000, message: "[frontend] Vite dev server ready on http://127.0.0.1:4173" },
              { timestamp: 1_733_220_006_000, message: "untagged prepare output" },
            ],
          };
        }
        if (stream === "sc-postgres/sc-postgres/task-snap-1") {
          return {
            events: [{ timestamp: 1_733_220_002_000, message: "database system is ready to accept connections" }],
          };
        }
        throw Object.assign(new Error("Missing stream"), { name: "ResourceNotFoundException" });
      },
    };

    const executor = makeExecutor(new FakeEcs(), undefined, { logsClient });
    const lines = await executor.readPreviewLogsSnapshot({
      runId: "prev-snap-1",
      executionRef: "arn:aws:ecs:ap-south-1:123456789:task/sdlc-cluster/task-snap-1",
      services: ["backend", "frontend"],
      sidecars: ["postgres", "redis"],
    });

    assert.deepEqual(requestedStreams, [
      "worker/worker/task-snap-1",
      "sc-postgres/sc-postgres/task-snap-1",
      "sc-redis/sc-redis/task-snap-1",
    ]);
    assert.deepEqual(lines, [
      {
        service: "postgres",
        stream: "stdout",
        line: "database system is ready to accept connections",
        at: new Date(1_733_220_002_000).toISOString(),
      },
      {
        service: "backend",
        stream: "stdout",
        line: "Now listening on http://0.0.0.0:8080",
        at: new Date(1_733_220_003_000).toISOString(),
      },
      {
        service: "frontend",
        stream: "stdout",
        line: "Vite dev server ready on http://127.0.0.1:4173",
        at: new Date(1_733_220_005_000).toISOString(),
      },
    ]);
  });
});

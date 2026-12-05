import { GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  DescribeTasksCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
  type RunTaskCommandInput,
} from "@aws-sdk/client-ecs";
import type { PreviewLogLine, SandboxImageStatus } from "@sdlc-ai/shared";
import { SandboxError } from "../errors.js";
import type {
  ExecutionHandle,
  ExecutionPlane,
  ExecutionPlaneCapabilities,
  ExecutionStatus,
  LaunchRunRequest,
  PreviewEndpoint,
  ReadPreviewLogsSnapshotInput,
  StreamSidecarLogsInput,
} from "../ports.js";
import type { TaskDefCache } from "./ecs-task-def-store.js";
import type { EfsAccessPointManager } from "./efs-access-points.js";
import {
  buildRegisterTaskDefInput,
  computeTaskDefShapeHash,
  snapToFargateSizing,
  type EcsCpuArchitecture,
  type EcsTaskDefShape,
} from "./fargate-sizing.js";
import { prepareLaunchSpec } from "./launch-spec.js";

/**
 * Minimal injectable surface over `@aws-sdk/client-ecs` so unit tests need no
 * AWS mocking library: tests pass an object whose `send` inspects `command.input`.
 */
export interface EcsClientLike {
  send(command: object): Promise<unknown>;
}

export interface CloudWatchLogsClientLike {
  send(command: object): Promise<unknown>;
}

export interface EcsExecutorOptions {
  client: EcsClientLike;
  logsClient?: CloudWatchLogsClientLike;
  sidecarLogPollMs?: number;
  taskDefCache: TaskDefCache;
  cluster: string;
  subnets: readonly string[];
  securityGroups: readonly string[];
  assignPublicIp: boolean;
  runtimeImage: string;
  executionRoleArn: string;
  taskRoleArn: string;
  logGroup: string;
  efsFileSystemId: string;
  efsAccessPointManager?: Pick<EfsAccessPointManager, "ensureOrgAccessPoint">;
  taskFamilyPrefix: string;
  cpuArchitecture: EcsCpuArchitecture;
  workerEphemeralStorageGiB: number;
  region: string;
}

interface EcsTagLike {
  key?: string;
  value?: string;
}

interface EcsContainerLike {
  name?: string;
  exitCode?: number;
  reason?: string;
  networkInterfaces?: Array<{ privateIpv4Address?: string }>;
}

interface EcsAttachmentLike {
  type?: string;
  details?: Array<{ name?: string; value?: string }>;
}

interface EcsTaskLike {
  taskArn?: string;
  lastStatus?: string;
  stoppedReason?: string;
  group?: string;
  createdAt?: Date | string;
  tags?: EcsTagLike[];
  containers?: EcsContainerLike[];
  attachments?: EcsAttachmentLike[];
}

interface RunTaskResultLike {
  tasks?: EcsTaskLike[];
  failures?: Array<{ reason?: string; arn?: string; detail?: string }>;
}

interface DescribeTasksResultLike {
  tasks?: EcsTaskLike[];
  failures?: Array<{ reason?: string }>;
}

interface ListTasksResultLike {
  taskArns?: string[];
  nextToken?: string;
}

interface RegisterTaskDefResultLike {
  taskDefinition?: { taskDefinitionArn?: string; family?: string };
}

interface GetLogEventsResultLike {
  events?: Array<{ timestamp?: number; message?: string }>;
  nextForwardToken?: string;
}

const DEFAULT_SIDECAR_LOG_POLL_MS = 2_000;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const ORPHAN_GRACE_MS = 60_000;
const DESCRIBE_BATCH_SIZE = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(err: unknown): string {
  if (isRecord(err) && typeof err.name === "string") return err.name;
  return err instanceof Error ? err.name : "";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNotFoundError(err: unknown): boolean {
  const name = errorName(err);
  if (name === "ResourceNotFoundException") return true;
  const msg = errorMessage(err).toLowerCase();
  return /not found|not running|already stopped|does not exist|unable to describe/i.test(msg);
}

function isInactiveTaskDefError(err: unknown): boolean {
  const name = errorName(err);
  const msg = errorMessage(err).toLowerCase();
  const inactive = /inactive|deregister|unable to find|does not exist|not found/.test(msg);
  return (name === "ClientException" || name === "InvalidParameterException") && inactive;
}

function tagValue(task: EcsTaskLike, key: string): string | undefined {
  return task.tags?.find((tag) => tag.key === key)?.value;
}

const PREFIXED_SERVICE_LOG_RE = /^\[([a-zA-Z0-9._-]+)\]\s?(.*)$/;

/** Extracts `[service] message` lines mirrored by `LogBatcher` when `service` is a configured preview process. */
export function parsePrefixedServiceLogLine(
  raw: string,
  allowedServices: ReadonlySet<string>,
): { service: string; line: string } | null {
  const match = raw.match(PREFIXED_SERVICE_LOG_RE);
  if (!match || !match[1]) return null;
  const service = match[1];
  if (!allowedServices.has(service)) return null;
  return { service, line: match[2] ?? "" };
}

export class EcsExecutor implements ExecutionPlane {
  readonly kind = "ecs" as const;
  readonly capabilities: ExecutionPlaneCapabilities = {
    survivesApiRestart: true,
    reconcileGraceMs: 45_000,
  };

  private readonly client: EcsClientLike;
  private readonly logsClient?: CloudWatchLogsClientLike;
  private readonly sidecarLogPollMs: number;
  private readonly taskDefCache: TaskDefCache;
  private readonly cluster: string;
  private readonly subnets: readonly string[];
  private readonly securityGroups: readonly string[];
  private readonly assignPublicIp: boolean;
  private readonly runtimeImage: string;
  private readonly executionRoleArn: string;
  private readonly taskRoleArn: string;
  private readonly logGroup: string;
  private readonly efsFileSystemId: string;
  private readonly efsAccessPointManager?: Pick<EfsAccessPointManager, "ensureOrgAccessPoint">;
  private readonly taskFamilyPrefix: string;
  private readonly cpuArchitecture: EcsCpuArchitecture;
  private readonly workerEphemeralStorageGiB: number;
  private readonly region: string;
  private readonly launchingRunIds = new Set<string>();

  constructor(options: EcsExecutorOptions) {
    this.client = options.client;
    this.logsClient = options.logsClient;
    this.sidecarLogPollMs = options.sidecarLogPollMs ?? DEFAULT_SIDECAR_LOG_POLL_MS;
    this.taskDefCache = options.taskDefCache;
    this.cluster = options.cluster;
    this.subnets = options.subnets;
    this.securityGroups = options.securityGroups;
    this.assignPublicIp = options.assignPublicIp;
    this.runtimeImage = options.runtimeImage;
    this.executionRoleArn = options.executionRoleArn;
    this.taskRoleArn = options.taskRoleArn;
    this.logGroup = options.logGroup;
    this.efsFileSystemId = options.efsFileSystemId;
    this.efsAccessPointManager = options.efsAccessPointManager;
    this.taskFamilyPrefix = options.taskFamilyPrefix;
    this.cpuArchitecture = options.cpuArchitecture;
    this.workerEphemeralStorageGiB = options.workerEphemeralStorageGiB;
    this.region = options.region;
  }

  async checkRuntimeHealth(): Promise<SandboxImageStatus> {
    // The runtime image is pinned by an immutable ECR tag in Terraform; ECS
    // itself reports pull failures through the task's container status.
    return { ok: true, warning: null };
  }

  async onControlPlaneShutdown(): Promise<void> {
    // Intentionally a no-op: stopping Fargate workers on API deploy would kill
    // live runs. Orphan cleanup happens on the next boot's sweep instead.
  }

  async launch(req: LaunchRunRequest): Promise<ExecutionHandle> {
    const extraWorkerEnv: Record<string, string> = {
      SDLC_CACHE_ROOT: `/mnt/sdlc-cache/${req.projectSlug}`,
    };
    if (req.sidecars.length > 0) {
      extraWorkerEnv.SDLC_SIDECAR_HOSTS = req.sidecars.map((sidecar) => sidecar.name).join(",");
    }

    const prepared = prepareLaunchSpec(req, extraWorkerEnv);

    const containerOverrides = [
      {
        name: "worker",
        environment: Object.entries(prepared.workerEnv).map(([name, value]) => ({ name, value })),
      },
      ...prepared.sidecars.map((sidecar) => ({
        name: `sc-${sidecar.name}`,
        environment: Object.entries(sidecar.env).map(([name, value]) => ({ name, value })),
      })),
    ];

    if (JSON.stringify(containerOverrides).length > 8192) {
      throw new SandboxError("ECS container overrides exceed the 8 KiB RunTask limit");
    }

    const accessPointId =
      req.efsAccessPointId ?? (await this.efsAccessPointManager?.ensureOrgAccessPoint(req.orgId));
    if (!accessPointId) {
      throw new SandboxError(`Missing EFS access point ID for organization "${req.orgId}"`);
    }

    const sizing = snapToFargateSizing(req.resources.cpu, req.resources.memoryMb);
    const shape: EcsTaskDefShape = {
      runtimeImage: this.runtimeImage,
      workerImage: req.image,
      cpu: sizing.cpu,
      memory: sizing.memory,
      ephemeralStorageGiB: this.workerEphemeralStorageGiB,
      cpuArchitecture: this.cpuArchitecture,
      sidecars: prepared.sidecars.map((sidecar) => ({
        name: sidecar.name,
        image: sidecar.image,
        command: sidecar.command,
        ports: sidecar.ports,
      })),
      efsFileSystemId: this.efsFileSystemId,
      efsAccessPointId: accessPointId,
      logGroup: this.logGroup,
      region: this.region,
      executionRoleArn: this.executionRoleArn,
      taskRoleArn: this.taskRoleArn,
      ...(req.publishPort !== undefined ? { previewPort: req.publishPort } : {}),
    };
    const shapeHash = computeTaskDefShapeHash(shape);
    const family = `${this.taskFamilyPrefix}-${req.orgId.slice(0, 8)}-${shapeHash.slice(0, 8)}`;

    this.launchingRunIds.add(req.runId);
    try {
      const taskDefinitionArn = await this.resolveTaskDefinition(shapeHash, family, shape);

      const runInput: RunTaskCommandInput = {
        cluster: this.cluster,
        taskDefinition: taskDefinitionArn,
        launchType: "FARGATE",
        count: 1,
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: [...this.subnets],
            securityGroups: [...this.securityGroups],
            assignPublicIp: this.assignPublicIp ? "ENABLED" : "DISABLED",
          },
        },
        overrides: { containerOverrides },
        startedBy: "sdlc-ai",
        enableECSManagedTags: true,
        tags: [
          { key: "sdlc:managed", value: "true" },
          { key: "sdlc:org-id", value: req.orgId },
          { key: "sdlc:run-id", value: req.runId },
          { key: "sdlc:task-id", value: req.taskId },
          { key: "sdlc:project", value: req.projectSlug },
        ],
      };

      let result: RunTaskResultLike;
      try {
        result = (await this.client.send(new RunTaskCommand(runInput))) as RunTaskResultLike;
      } catch (err) {
        if (!isInactiveTaskDefError(err)) throw err;
        await this.taskDefCache.evict(shapeHash);
        const refreshedArn = await this.resolveTaskDefinition(shapeHash, family, shape);
        result = (await this.client.send(
          new RunTaskCommand({ ...runInput, taskDefinition: refreshedArn }),
        )) as RunTaskResultLike;
      }

      if (result.failures && result.failures.length > 0) {
        const detail = result.failures
          .map((failure) => failure.reason ?? failure.detail ?? failure.arn ?? "unknown")
          .join("; ");
        throw new SandboxError(`ECS RunTask failed: ${detail}`);
      }

      const taskArn = result.tasks?.[0]?.taskArn;
      if (!taskArn) {
        throw new SandboxError("ECS RunTask returned no task ARN");
      }
      return { executionRef: taskArn };
    } finally {
      this.launchingRunIds.delete(req.runId);
    }
  }

  private async resolveTaskDefinition(
    shapeHash: string,
    family: string,
    shape: EcsTaskDefShape,
  ): Promise<string> {
    const cached = await this.taskDefCache.findByShapeHash(shapeHash);
    if (cached) return cached.arn;

    const registered = (await this.client.send(
      new RegisterTaskDefinitionCommand(buildRegisterTaskDefInput(family, shape)),
    )) as RegisterTaskDefResultLike;

    const arn = registered.taskDefinition?.taskDefinitionArn;
    if (!arn) {
      throw new SandboxError("ECS RegisterTaskDefinition returned no task definition ARN");
    }
    const registeredFamily = registered.taskDefinition?.family ?? family;
    await this.taskDefCache.upsert({ shapeHash, family: registeredFamily, arn });
    return arn;
  }

  async stop(executionRef: string): Promise<void> {
    if (!executionRef) return;
    try {
      await this.client.send(
        new StopTaskCommand({
          cluster: this.cluster,
          task: executionRef,
          reason: "Stopped by SDLC-AI control plane",
        }),
      );
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async inspect(executionRef: string): Promise<ExecutionStatus> {
    const result = (await this.client.send(
      new DescribeTasksCommand({ cluster: this.cluster, tasks: [executionRef] }),
    )) as DescribeTasksResultLike;

    const task = result.tasks?.[0];
    if (!task) {
      return { state: "MISSING" };
    }

    const lastStatus = task.lastStatus ?? "";
    if (lastStatus !== "STOPPED" && lastStatus !== "DELETED") {
      return { state: "RUNNING", exitCode: null, error: null };
    }

    const worker = task.containers?.find((container) => container.name === "worker");
    const init = task.containers?.find((container) => container.name === "sdlc-runtime-init");

    const reasons: string[] = [];
    if (worker?.reason) reasons.push(worker.reason);
    if (init?.reason && init.exitCode !== undefined && init.exitCode !== 0) reasons.push(init.reason);
    if (task.stoppedReason) reasons.push(task.stoppedReason);

    return {
      state: "EXITED",
      exitCode: worker?.exitCode ?? null,
      error: reasons.length > 0 ? [...new Set(reasons)].join(" — ") : null,
    };
  }

  async resolvePreviewEndpoint(executionRef: string, containerPort: number): Promise<PreviewEndpoint | null> {
    if (!executionRef) return null;
    const result = (await this.client.send(
      new DescribeTasksCommand({ cluster: this.cluster, tasks: [executionRef] }),
    )) as DescribeTasksResultLike;

    const task = result.tasks?.[0];
    if (!task) return null;
    const lastStatus = task.lastStatus ?? "";
    if (lastStatus === "STOPPED" || lastStatus === "DELETED") {
      return null;
    }

    let privateIp: string | undefined;
    for (const attachment of task.attachments ?? []) {
      if (attachment.type && attachment.type !== "ElasticNetworkInterface") continue;
      const found = attachment.details?.find((d) => d.name === "privateIPv4Address")?.value?.trim();
      if (found) {
        privateIp = found;
        break;
      }
    }

    if (!privateIp) {
      const worker = task.containers?.find((c) => c.name === "worker") ?? task.containers?.[0];
      privateIp = worker?.networkInterfaces?.[0]?.privateIpv4Address?.trim();
    }

    return privateIp ? { host: privateIp, port: containerPort } : null;
  }

  async streamSidecarLogs({ executionRef, sidecars, onLine, signal }: StreamSidecarLogsInput): Promise<void> {
    const taskId = executionRef.split("/").pop()?.trim();
    if (!taskId || sidecars.length === 0 || !this.logsClient || signal.aborted) {
      return;
    }

    const nextTokens = new Map<string, string>();
    while (!signal.aborted) {
      for (const sidecarName of sidecars) {
        if (signal.aborted) break;
        const logStreamName = `sc-${sidecarName}/sc-${sidecarName}/${taskId}`;
        const token = nextTokens.get(sidecarName);
        try {
          const res = (await this.logsClient.send(
            new GetLogEventsCommand({
              logGroupName: this.logGroup,
              logStreamName,
              ...(token ? { nextToken: token, startFromHead: true } : { limit: 200, startFromHead: false }),
            }),
          )) as GetLogEventsResultLike;

          if (signal.aborted) break;
          for (const evt of res.events ?? []) {
            if (signal.aborted) break;
            onLine({
              service: sidecarName,
              stream: "stdout",
              line: evt.message ?? "",
              at: evt.timestamp !== undefined ? new Date(evt.timestamp).toISOString() : new Date().toISOString(),
            });
          }
          if (typeof res.nextForwardToken === "string" && res.nextForwardToken.length > 0) {
            nextTokens.set(sidecarName, res.nextForwardToken);
          }
        } catch (err) {
          if (!isNotFoundError(err) && !signal.aborted) {
            // Transient CloudWatch read error; retry on the next poll tick.
          }
        }
      }
      if (!signal.aborted) {
        await sleepAbortable(this.sidecarLogPollMs, signal);
      }
    }
  }

  private async readCloudWatchLogTail(
    logStreamName: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<NonNullable<GetLogEventsResultLike["events"]>> {
    if (!this.logsClient || signal?.aborted) return [];
    try {
      const res = (await this.logsClient.send(
        new GetLogEventsCommand({
          logGroupName: this.logGroup,
          logStreamName,
          limit,
          startFromHead: false,
        }),
      )) as GetLogEventsResultLike;
      return signal?.aborted ? [] : (res.events ?? []);
    } catch (err) {
      if (!isNotFoundError(err) && !signal?.aborted) {
        // Transient CloudWatch read error; return empty slice for this stream.
      }
      return [];
    }
  }

  async readPreviewLogsSnapshot({
    executionRef,
    services,
    sidecars = [],
    signal,
  }: ReadPreviewLogsSnapshotInput): Promise<PreviewLogLine[]> {
    const taskId = executionRef.split("/").pop()?.trim();
    if (!taskId || !this.logsClient || signal?.aborted) {
      return [];
    }

    const out: PreviewLogLine[] = [];

    if (services.length > 0) {
      const allowedServices = new Set(services);
      const events = await this.readCloudWatchLogTail(`worker/worker/${taskId}`, 500, signal);
      for (const evt of events) {
        const parsed = parsePrefixedServiceLogLine(evt.message ?? "", allowedServices);
        if (!parsed) continue;
        out.push({
          service: parsed.service,
          stream: "stdout",
          line: parsed.line,
          at: evt.timestamp !== undefined ? new Date(evt.timestamp).toISOString() : new Date().toISOString(),
        });
      }
    }

    for (const sidecarName of sidecars) {
      if (signal?.aborted) break;
      const events = await this.readCloudWatchLogTail(`sc-${sidecarName}/sc-${sidecarName}/${taskId}`, 200, signal);
      for (const evt of events) {
        out.push({
          service: sidecarName,
          stream: "stdout",
          line: evt.message ?? "",
          at: evt.timestamp !== undefined ? new Date(evt.timestamp).toISOString() : new Date().toISOString(),
        });
      }
    }

    out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return out;
  }

  async sweepOrphans(activeExecutionRefs: Set<string>): Promise<void> {
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = (await this.client.send(
        new ListTasksCommand({
          cluster: this.cluster,
          desiredStatus: "RUNNING",
          ...(nextToken ? { nextToken } : {}),
        }),
      )) as ListTasksResultLike;
      for (const arn of page.taskArns ?? []) arns.push(arn);
      nextToken = page.nextToken;
    } while (nextToken);

    for (let offset = 0; offset < arns.length; offset += DESCRIBE_BATCH_SIZE) {
      const batch = arns.slice(offset, offset + DESCRIBE_BATCH_SIZE);
      if (batch.length === 0) continue;

      const described = (await this.client.send(
        new DescribeTasksCommand({ cluster: this.cluster, tasks: batch, include: ["TAGS"] }),
      )) as DescribeTasksResultLike;

      for (const task of described.tasks ?? []) {
        const arn = task.taskArn;
        if (!arn) continue;
        if (tagValue(task, "sdlc:managed") !== "true") continue;
        if (task.group?.startsWith("service:")) continue;

        const runId = tagValue(task, "sdlc:run-id");
        if (activeExecutionRefs.has(arn)) continue;
        if (runId && this.launchingRunIds.has(runId)) continue;

        const createdAtMs = task.createdAt ? new Date(task.createdAt).getTime() : 0;
        if (Number.isFinite(createdAtMs) && Date.now() - createdAtMs < ORPHAN_GRACE_MS) continue;

        await this.stop(arn).catch((err) => {
          console.warn(`[ecs] failed to stop orphan task ${arn}:`, errorMessage(err));
        });
      }
    }
  }
}

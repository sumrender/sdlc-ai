import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SandboxImageStatus } from "@sdlc-ai/shared";
import { SandboxError } from "../errors.js";
import type {
  ExecutionHandle,
  ExecutionPlane,
  ExecutionPlaneCapabilities,
  ExecutionStatus,
  LaunchRunRequest,
  PreviewEndpoint,
  StreamSidecarLogsInput,
} from "../ports.js";
import { checkRuntimeImage } from "../sandbox/image-stamp.js";
import { runProcess, type ProcessOptions } from "../sandbox/process.js";
import type { ExecResult } from "../sandbox/process.js";
import { assertValidIdentifier, assertValidImage, prepareLaunchSpec } from "./launch-spec.js";

export type ProcessRunner = (bin: string, args: string[], options?: ProcessOptions) => Promise<ExecResult>;
export type SpawnProcessFn = (
  bin: string,
  args: readonly string[],
  options: { stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean },
) => ChildProcess;

export interface LocalDockerExecutorOptions {
  dockerBin?: string;
  runtimeImage?: string;
  execProcess?: ProcessRunner;
  spawnProcess?: SpawnProcessFn;
  tempDir?: string;
}

function sanitizeContainerPart(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean.length > 0 ? clean : "run";
}

export function workerContainerName(runId: string): string {
  return `sdlc-run-${sanitizeContainerPart(runId).slice(0, 8)}`;
}

export function runtimeVolumeName(runId: string): string {
  return `sdlc-rt-${sanitizeContainerPart(runId).slice(0, 8)}`;
}

export function sidecarContainerName(runId: string, sidecarName: string): string {
  return `sdlc-sc-${sanitizeContainerPart(runId).slice(0, 8)}-${sanitizeContainerPart(sidecarName)}`;
}

function serializeEnvFile(entries: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (!key || /[\s=#\r\n\0]/.test(key)) {
      throw new SandboxError(`Invalid environment variable name "${key}"`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new SandboxError(`Environment variable "${key}" contains unsupported newline or null bytes for docker --env-file`);
    }
    lines.push(`${key}=${value}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LocalDockerExecutor implements ExecutionPlane {
  readonly kind = "local-docker" as const;
  readonly capabilities: ExecutionPlaneCapabilities = {
    survivesApiRestart: false,
    reconcileGraceMs: 15_000,
  };

  private readonly dockerBin: string;
  private readonly runtimeImage: string;
  private readonly execProcess: ProcessRunner;
  private readonly spawnProcess: SpawnProcessFn;
  private readonly tempDir: string;
  private readonly pendingEnvFiles = new Map<string, Set<string>>();
  private readonly launchingRunIds = new Set<string>();
  private readonly inFlightStops = new Map<string, Promise<void>>();

  constructor(options: LocalDockerExecutorOptions = {}) {
    this.dockerBin = options.dockerBin ?? "docker";
    this.runtimeImage = options.runtimeImage ?? "sdlc-ai-runtime:local";
    assertValidImage(this.runtimeImage, "runtime image");
    this.execProcess = options.execProcess ?? runProcess;
    this.spawnProcess = options.spawnProcess ?? ((bin, args, opts) => spawn(bin, [...args], opts));
    this.tempDir = options.tempDir ?? os.tmpdir();
  }

  private trackEnvFile(key: string, filePath: string): void {
    let set = this.pendingEnvFiles.get(key);
    if (!set) {
      set = new Set();
      this.pendingEnvFiles.set(key, set);
    }
    set.add(filePath);
  }

  private untrackAndDeleteEnvFile(keys: readonly string[], filePath: string): void {
    for (const key of keys) {
      const set = this.pendingEnvFiles.get(key);
      if (set) {
        set.delete(filePath);
        if (set.size === 0) this.pendingEnvFiles.delete(key);
      }
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore already-deleted temp env file.
    }
  }

  private pruneTrackedEnvFiles(keys: readonly string[]): void {
    for (const key of keys) {
      const set = this.pendingEnvFiles.get(key);
      if (!set) continue;
      for (const filePath of [...set]) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore already-deleted temp env file.
        }
      }
      this.pendingEnvFiles.delete(key);
    }
  }

  private writeTempEnvFile(trackingKeys: readonly string[], entries: Record<string, string>): string {
    const filePath = path.join(this.tempDir, `sdlc-env-${randomUUID()}.env`);
    const content = serializeEnvFile(entries);
    fs.mkdirSync(this.tempDir, { recursive: true });
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    for (const key of trackingKeys) {
      this.trackEnvFile(key, filePath);
    }
    return filePath;
  }

  async launch(req: LaunchRunRequest): Promise<ExecutionHandle> {
    const prepared = prepareLaunchSpec(req);
    const workerEnvEntries = prepared.workerEnv;
    serializeEnvFile(workerEnvEntries);

    const resolvedSidecars = prepared.sidecars.map((sidecar) => {
      // Validate env serialization upfront before launching any containers.
      serializeEnvFile(sidecar.env);
      return { sidecar, env: sidecar.env };
    });

    const workerName = workerContainerName(req.runId);
    const rtVolName = runtimeVolumeName(req.runId);
    const trackingKeys = [req.runId, workerName];

    this.launchingRunIds.add(req.runId);
    try {
      const volCreate = await this.execProcess(this.dockerBin, [
        "volume",
        "create",
        "--label",
        "sdlc.managed=true",
        "--label",
        "sdlc.ephemeral=true",
        "--label",
        `sdlc.org-id=${req.orgId}`,
        "--label",
        `sdlc.run-id=${req.runId}`,
        rtVolName,
      ]);
      if (volCreate.exitCode !== 0) {
        throw new SandboxError(
          `docker volume create "${rtVolName}" failed: ${volCreate.stderr.trim() || volCreate.stdout.trim() || `exit ${volCreate.exitCode}`}`,
        );
      }

      const initArgs = [
        "run",
        "--rm",
        "--user",
        "0",
        "--label",
        "sdlc.managed=true",
        "--label",
        `sdlc.org-id=${req.orgId}`,
        "--label",
        `sdlc.run-id=${req.runId}`,
        "--label",
        `sdlc.task-id=${req.taskId}`,
        "--entrypoint",
        "/bin/sh",
        "-v",
        `${rtVolName}:/target`,
        this.runtimeImage,
        "-c",
        "cp -a /opt/sdlc-runtime/. /target/",
      ];

      try {
        const initResult = await this.execProcess(this.dockerBin, initArgs);
        if (initResult.exitCode !== 0) {
          throw new SandboxError(
            `docker init runtime injection failed: ${initResult.stderr.trim() || initResult.stdout.trim() || `exit ${initResult.exitCode}`}`,
          );
        }
      } catch (err) {
        await this.stopByRunIdAndRef(req.runId, workerName).catch(() => undefined);
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(`failed to inject runtime volume: ${err instanceof Error ? err.message : String(err)}`);
      }

      const workerEnvFile = this.writeTempEnvFile(trackingKeys, workerEnvEntries);

      const workerArgs = [
        "run",
        "-d",
        "--init",
        "--name",
        workerName,
        "--user",
        "0",
        "--label",
        "sdlc.managed=true",
        "--label",
        `sdlc.org-id=${req.orgId}`,
        "--label",
        `sdlc.run-id=${req.runId}`,
        "--label",
        `sdlc.task-id=${req.taskId}`,
        "--add-host=host.docker.internal:host-gateway",
        ...resolvedSidecars.map(({ sidecar }) => `--add-host=${sidecar.name}:127.0.0.1`),
        "-v",
        `sdlc-cache-${req.orgId}-${req.projectSlug}:/cache`,
        "-v",
        `${rtVolName}:/opt/sdlc-runtime:ro`,
        `--cpus=${req.resources.cpu}`,
        `--memory=${req.resources.memoryMb}m`,
        ...(req.publishPort !== undefined ? ["-p", `127.0.0.1::${req.publishPort}`] : []),
        "--env-file",
        workerEnvFile,
        "--entrypoint",
        "/bin/sh",
        req.image,
        "/opt/sdlc-runtime/bin/bootstrap",
      ];

      try {
        const workerResult = await this.execProcess(this.dockerBin, workerArgs);
        if (workerResult.exitCode !== 0) {
          throw new SandboxError(
            `docker run worker failed: ${workerResult.stderr.trim() || workerResult.stdout.trim() || `exit ${workerResult.exitCode}`}`,
          );
        }
      } catch (err) {
        await this.stopByRunIdAndRef(req.runId, workerName).catch(() => undefined);
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(`failed to spawn docker worker: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.untrackAndDeleteEnvFile(trackingKeys, workerEnvFile);
      }

      try {
        for (const { sidecar, env: sidecarEnv } of resolvedSidecars) {
          const sidecarName = sidecarContainerName(req.runId, sidecar.name);
          const sidecarEnvFile = this.writeTempEnvFile(trackingKeys, sidecarEnv);

          const sidecarArgs = [
            "run",
            "-d",
            "--name",
            sidecarName,
            "--network",
            `container:${workerName}`,
            "--label",
            "sdlc.managed=true",
            "--label",
            `sdlc.org-id=${req.orgId}`,
            "--label",
            `sdlc.run-id=${req.runId}`,
            "--label",
            `sdlc.task-id=${req.taskId}`,
            "--label",
            `sdlc.sidecar=${sidecar.name}`,
            "--env-file",
            sidecarEnvFile,
            sidecar.image,
            ...(sidecar.command ?? []),
          ];

          try {
            const scResult = await this.execProcess(this.dockerBin, sidecarArgs);
            if (scResult.exitCode !== 0) {
              throw new SandboxError(
                `docker run sidecar "${sidecar.name}" failed: ${scResult.stderr.trim() || scResult.stdout.trim() || `exit ${scResult.exitCode}`}`,
              );
            }
          } finally {
            this.untrackAndDeleteEnvFile(trackingKeys, sidecarEnvFile);
          }
        }
      } catch (err) {
        await this.stopByRunIdAndRef(req.runId, workerName).catch(() => undefined);
        if (err instanceof SandboxError) throw err;
        throw new SandboxError(`failed to spawn sidecar container: ${err instanceof Error ? err.message : String(err)}`);
      }

      return { executionRef: workerName };
    } finally {
      this.launchingRunIds.delete(req.runId);
    }
  }

  private async stopByRunIdAndRef(runId: string | null, executionRef: string): Promise<void> {
    const idsToRemove = new Set<string>();

    if (runId) {
      const ps = await this.execProcess(this.dockerBin, [
        "ps",
        "-aq",
        "--filter",
        `label=sdlc.run-id=${runId}`,
      ]).catch(() => null);
      if (ps && ps.exitCode === 0) {
        for (const line of ps.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) idsToRemove.add(trimmed);
        }
      }
    }

    if (idsToRemove.size === 0 && executionRef) {
      const psByRef = await this.execProcess(this.dockerBin, [
        "ps",
        "-aq",
        "--filter",
        `label=sdlc.run-id=${executionRef}`,
      ]).catch(() => null);
      if (psByRef && psByRef.exitCode === 0) {
        for (const line of psByRef.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) idsToRemove.add(trimmed);
        }
      }
      const prefix = executionRef.startsWith("sdlc-run-")
        ? executionRef.slice("sdlc-run-".length)
        : sanitizeContainerPart(executionRef).slice(0, 8);
      if (prefix) {
        const psSc = await this.execProcess(this.dockerBin, [
          "ps",
          "-aq",
          "--filter",
          `name=^/?sdlc-sc-${prefix}-`,
        ]).catch(() => null);
        if (psSc && psSc.exitCode === 0) {
          for (const line of psSc.stdout.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) idsToRemove.add(trimmed);
          }
        }
      }
      if (idsToRemove.size === 0) {
        idsToRemove.add(executionRef.startsWith("sdlc-run-") ? executionRef : workerContainerName(executionRef));
      }
    }

    if (idsToRemove.size > 0) {
      await this.execProcess(this.dockerBin, ["rm", "-f", ...idsToRemove]).catch(() => undefined);
    }

    await this.removeRuntimeVolumes(runId, executionRef);

    const keys = runId ? [runId, executionRef] : [executionRef];
    this.pruneTrackedEnvFiles(keys);
  }

  private async removeRuntimeVolumes(runId: string | null, executionRef: string): Promise<void> {
    const volumesToRemove = new Set<string>();
    const filterLabel = runId ?? executionRef;
    if (filterLabel) {
      const ls = await this.execProcess(this.dockerBin, [
        "volume",
        "ls",
        "-q",
        "--filter",
        "label=sdlc.managed=true",
        "--filter",
        `label=sdlc.run-id=${filterLabel}`,
      ]).catch(() => null);
      if (ls && ls.exitCode === 0) {
        for (const line of ls.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith("sdlc-rt-")) {
            volumesToRemove.add(trimmed);
          }
        }
      }
    }
    if (runId) {
      volumesToRemove.add(runtimeVolumeName(runId));
    } else if (executionRef.startsWith("sdlc-run-")) {
      volumesToRemove.add(`sdlc-rt-${executionRef.slice("sdlc-run-".length)}`);
    } else if (executionRef) {
      volumesToRemove.add(runtimeVolumeName(executionRef));
    }

    if (volumesToRemove.size > 0) {
      const volArgs = ["volume", "rm", "-f", ...volumesToRemove];
      const volRes = await this.execProcess(this.dockerBin, volArgs).catch(() => null);
      if (volRes && volRes.exitCode !== 0) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await this.execProcess(this.dockerBin, volArgs).catch(() => undefined);
      }
    }
  }

  async stop(executionRef: string): Promise<void> {
    if (!executionRef) return;
    assertValidIdentifier(executionRef, "executionRef");

    const existing = this.inFlightStops.get(executionRef);
    if (existing) {
      await existing;
      return;
    }

    const promise = (async () => {
      let runId: string | null = null;
      const inspectRes = await this.execProcess(this.dockerBin, [
        "inspect",
        "--format",
        '{{index .Config.Labels "sdlc.run-id"}}',
        executionRef,
      ]).catch(() => null);

      if (inspectRes && inspectRes.exitCode === 0) {
        const raw = inspectRes.stdout.trim();
        if (raw && raw !== "<no value>") {
          runId = raw;
        }
      }

      await this.stopByRunIdAndRef(runId, executionRef);
    })().finally(() => {
      if (this.inFlightStops.get(executionRef) === promise) {
        this.inFlightStops.delete(executionRef);
      }
    });

    this.inFlightStops.set(executionRef, promise);
    await promise;
  }

  async inspect(executionRef: string): Promise<ExecutionStatus> {
    if (!executionRef || executionRef.startsWith("-") || /[\s\0]/.test(executionRef)) {
      return { state: "MISSING" };
    }

    const res = await this.execProcess(this.dockerBin, [
      "inspect",
      "--format",
      "{{json .State}}",
      executionRef,
    ]);

    if (res.exitCode !== 0) {
      return { state: "MISSING" };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(res.stdout.trim());
    } catch {
      return { state: "EXITED", exitCode: null, error: "Invalid docker inspect state JSON" };
    }

    if (!isRecord(parsedRaw)) {
      return { state: "EXITED", exitCode: null, error: "Invalid docker inspect state JSON" };
    }

    if (parsedRaw.Running === true) {
      return { state: "RUNNING", exitCode: null, error: null };
    }

    const exitCode = typeof parsedRaw.ExitCode === "number" ? parsedRaw.ExitCode : null;
    const rawError =
      typeof parsedRaw.Error === "string" && parsedRaw.Error.trim().length > 0 ? parsedRaw.Error.trim() : null;
    const oomKilled = parsedRaw.OOMKilled === true;
    const error = oomKilled
      ? rawError
        ? `Container OOMKilled: ${rawError}`
        : "Container OOMKilled"
      : rawError;

    return { state: "EXITED", exitCode, error };
  }

  async resolvePreviewEndpoint(executionRef: string, containerPort: number): Promise<PreviewEndpoint | null> {
    if (!executionRef || executionRef.startsWith("-") || /[\s\0]/.test(executionRef)) {
      return null;
    }

    const res = await this.execProcess(this.dockerBin, [
      "port",
      executionRef,
      `${containerPort}/tcp`,
    ]).catch(() => null);
    if (!res || res.exitCode !== 0) {
      return null;
    }

    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/:(\d+)$/);
      if (match) {
        const hostPort = Number(match[1]);
        if (Number.isInteger(hostPort) && hostPort > 0) {
          return { host: "127.0.0.1", port: hostPort };
        }
      }
    }

    return null;
  }

  async streamSidecarLogs({ runId, sidecars, onLine, signal }: StreamSidecarLogsInput): Promise<void> {
    if (signal.aborted) return;

    const ps = await this.execProcess(this.dockerBin, [
      "ps",
      "-a",
      "--filter",
      `label=sdlc.run-id=${runId}`,
      "--filter",
      "label=sdlc.sidecar",
      "--format",
      '{{.Names}}\t{{.Label "sdlc.sidecar"}}',
    ]).catch(() => null);

    if (!ps || ps.exitCode !== 0 || signal.aborted) return;

    const allowedSidecars = sidecars.length > 0 ? new Set(sidecars) : null;
    const targets: Array<{ containerName: string; serviceName: string }> = [];
    for (const raw of ps.stdout.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const [containerName = "", serviceName = ""] = trimmed.split("\t");
      const cleanContainer = containerName.trim();
      const cleanService = serviceName.trim();
      if (!cleanContainer || !cleanService) continue;
      if (allowedSidecars && !allowedSidecars.has(cleanService)) continue;
      targets.push({ containerName: cleanContainer, serviceName: cleanService });
    }

    if (targets.length === 0) return;

    const DOCKER_TS_RE = /^(\d{4}-\d{2}-\d{2}T\S+)\s?(.*)$/;
    const children: ChildProcess[] = [];

    const parseAndEmit = (serviceName: string, stream: "stdout" | "stderr", rawLine: string) => {
      if (signal.aborted) return;
      const match = rawLine.match(DOCKER_TS_RE);
      if (match && match[1]) {
        onLine({
          service: serviceName,
          stream,
          at: match[1],
          line: match[2] ?? "",
        });
      } else {
        onLine({
          service: serviceName,
          stream,
          at: new Date().toISOString(),
          line: rawLine,
        });
      }
    };

    const promises = targets.map(({ containerName, serviceName }) => {
      return new Promise<void>((resolve) => {
        const child = this.spawnProcess(
          this.dockerBin,
          ["logs", "-f", "--tail", "200", "--timestamps", containerName],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        children.push(child);

        for (const streamKind of ["stdout", "stderr"] as const) {
          const readable = child[streamKind];
          if (!readable) continue;
          const decoder = new StringDecoder("utf8");
          let pending = "";
          readable.on("data", (chunk: Buffer) => {
            pending += decoder.write(chunk);
            let idx: number;
            while ((idx = pending.indexOf("\n")) >= 0) {
              const line = pending.slice(0, idx).replace(/\r$/, "");
              pending = pending.slice(idx + 1);
              parseAndEmit(serviceName, streamKind, line);
            }
          });
          readable.on("end", () => {
            pending += decoder.end();
            if (pending.length > 0) {
              parseAndEmit(serviceName, streamKind, pending.replace(/\r$/, ""));
              pending = "";
            }
          });
        }

        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        child.once("close", finish);
        child.once("error", finish);
      });
    });

    const killAll = () => {
      for (const child of children) {
        if (typeof child.exitCode === "number" || child.killed) continue;
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      const killTimer = setTimeout(() => {
        for (const child of children) {
          if (typeof child.exitCode === "number") continue;
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }, 1000);
      killTimer.unref?.();
    };

    signal.addEventListener("abort", killAll, { once: true });
    if (signal.aborted) killAll();
    try {
      await Promise.all(promises);
    } finally {
      signal.removeEventListener("abort", killAll);
      killAll();
    }
  }

  async checkRuntimeHealth(): Promise<SandboxImageStatus> {
    return checkRuntimeImage(this.runtimeImage, this.dockerBin, this.execProcess);
  }

  async onControlPlaneShutdown(): Promise<void> {
    await this.sweepOrphans(new Set());
  }

  async sweepOrphans(activeExecutionRefs: Set<string>): Promise<void> {
    const res = await this.execProcess(this.dockerBin, [
      "ps",
      "-a",
      "--filter",
      "label=sdlc.managed=true",
      "--format",
      '{{.ID}}\t{{.Label "sdlc.run-id"}}\t{{.Names}}',
    ]);
    if (res.exitCode !== 0) return;

    const orphanIds: string[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [id = "", runId = "", name = ""] = trimmed.split("\t");
      const cleanId = id.trim();
      const cleanRunId = runId.trim();
      const cleanName = name.trim();

      const isLaunching =
        (cleanRunId.length > 0 && this.launchingRunIds.has(cleanRunId)) ||
        [...this.launchingRunIds].some((activeRunId) => workerContainerName(activeRunId) === cleanName);

      const isActive =
        isLaunching ||
        (cleanRunId.length > 0 && activeExecutionRefs.has(cleanRunId)) ||
        (cleanId.length > 0 && activeExecutionRefs.has(cleanId)) ||
        (cleanName.length > 0 && activeExecutionRefs.has(cleanName)) ||
        (cleanRunId.length > 0 && activeExecutionRefs.has(workerContainerName(cleanRunId)));

      if (!isActive) {
        const target = cleanId || cleanName;
        if (target) orphanIds.push(target);
      }
    }

    if (orphanIds.length > 0) {
      await this.execProcess(this.dockerBin, ["rm", "-f", ...orphanIds]).catch(() => undefined);
    }

    const volRes = await this.execProcess(this.dockerBin, [
      "volume",
      "ls",
      "--filter",
      "label=sdlc.managed=true",
      "--format",
      '{{.Name}}\t{{.Label "sdlc.run-id"}}',
    ]).catch(() => null);
    if (!volRes || volRes.exitCode !== 0) return;

    const orphanVolumes: string[] = [];
    for (const line of volRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [volName = "", runId = ""] = trimmed.split("\t");
      const cleanName = volName.trim();
      const cleanRunId = runId.trim();
      // Never touch persistent project cache volumes (sdlc-cache-*).
      if (!cleanName.startsWith("sdlc-rt-")) continue;

      const isLaunching =
        (cleanRunId.length > 0 && this.launchingRunIds.has(cleanRunId)) ||
        [...this.launchingRunIds].some((activeRunId) => runtimeVolumeName(activeRunId) === cleanName);

      const isActive =
        isLaunching ||
        (cleanRunId.length > 0 && activeExecutionRefs.has(cleanRunId)) ||
        (cleanRunId.length > 0 && activeExecutionRefs.has(workerContainerName(cleanRunId))) ||
        [...activeExecutionRefs].some(
          (ref) => ref.startsWith("sdlc-run-") && `sdlc-rt-${ref.slice("sdlc-run-".length)}` === cleanName,
        );

      if (!isActive) {
        orphanVolumes.push(cleanName);
      }
    }

    if (orphanVolumes.length > 0) {
      await this.execProcess(this.dockerBin, ["volume", "rm", "-f", ...orphanVolumes]).catch(() => undefined);
    }
  }
}

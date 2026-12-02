import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveSecretRefsOrThrow,
  type CommandSpec,
  type Component,
  type ProcessSpec,
} from "@sdlc-ai/shared";
import type { LogFn } from "./client.js";
import { resolveSafeRepoPath } from "./env-files.js";
import { runShell, tailText } from "./shell.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "proc";
}

function buildProcessEnv(
  globalEnv: Record<string, string>,
  resolvedProcEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  // Never leak CI=1 implicitly into supervised dev/preview servers.
  delete merged.CI;
  for (const [k, v] of Object.entries(globalEnv)) {
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(resolvedProcEnv)) {
    merged[k] = v;
  }
  return merged;
}

function readLogTail(logPath: string, maxChars = 4000): string {
  try {
    const content = fs.readFileSync(logPath, "utf8");
    return tailText(content, maxChars).trim();
  } catch {
    return "(no process log output)";
  }
}

interface SpawnedProcess {
  spec: ProcessSpec;
  child: ChildProcess;
  logPath: string;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
}

async function waitForProcessReady(
  proc: SpawnedProcess,
  procEnv: NodeJS.ProcessEnv,
  log: LogFn,
  signal?: AbortSignal,
): Promise<void> {
  const timeoutSec = proc.spec.readyTimeoutSec;
  const deadline = Date.now() + timeoutSec * 1000;
  let lastError = "";

  while (true) {
    if (signal?.aborted) {
      throw new Error(`Aborted while waiting for process "${proc.spec.name}"`);
    }
    if (proc.exited) {
      const tail = readLogTail(proc.logPath);
      throw new Error(
        `Process "${proc.spec.name}" exited prematurely (code=${proc.exitCode ?? "null"}, signal=${proc.exitSignal ?? "null"}):\n${tail}`,
      );
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const tail = readLogTail(proc.logPath);
      throw new Error(
        `Process "${proc.spec.name}" did not become ready within ${timeoutSec}s (${lastError || "timeout"}):\n${tail}`,
      );
    }

    let urlReady = true;
    if (proc.spec.readyUrl) {
      urlReady = false;
      try {
        const res = await fetch(proc.spec.readyUrl, {
          signal: AbortSignal.timeout(Math.min(2000, remaining)),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.status < 500) {
          urlReady = true;
        } else {
          lastError = `HTTP ${res.status} from ${proc.spec.readyUrl}`;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    let cmdReady = true;
    if (urlReady && proc.spec.readyCmd && proc.spec.readyCmd.trim().length > 0) {
      cmdReady = false;
      const envStrings: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(procEnv)) {
        envStrings[k] = v;
      }
      const res = await runShell(proc.spec.readyCmd, {
        env: envStrings,
        timeoutMs: Math.min(5000, remaining),
        signal,
      });
      if (res.exitCode === 0) {
        cmdReady = true;
      } else {
        lastError = (res.stderr || res.stdout || `exit ${res.exitCode}`).trim().slice(-300);
      }
    }

    if (urlReady && cmdReady) {
      log(`Process "${proc.spec.name}" is ready`, "system");
      return;
    }

    await sleep(Math.min(250, Math.max(10, deadline - Date.now())));
  }
}

function isGroupOrPidAlive(pid: number, exited: boolean): boolean {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      // Process group gone; fall back to direct pid check only if child hasn't exited.
    }
  }
  if (exited) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcessGroup(proc: SpawnedProcess): Promise<void> {
  const pid = proc.child.pid;
  if (pid === undefined) return;
  if (proc.exited && !isGroupOrPidAlive(pid, proc.exited)) return;

  const sendSignal = (sig: NodeJS.Signals): void => {
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fallback to direct pid if group does not exist.
      }
    }
    if (!proc.exited) {
      try {
        process.kill(pid, sig);
      } catch {
        // Already dead.
      }
    }
  };

  sendSignal("SIGTERM");

  const deadline = Date.now() + 3000;
  while (isGroupOrPidAlive(pid, proc.exited) && Date.now() < deadline) {
    await sleep(50);
  }

  if (isGroupOrPidAlive(pid, proc.exited)) {
    sendSignal("SIGKILL");
    const killDeadline = Date.now() + 1000;
    while (isGroupOrPidAlive(pid, proc.exited) && Date.now() < killDeadline) {
      await sleep(50);
    }
  }
}

export interface SupervisedProcessTarget {
  prepare: readonly CommandSpec[];
  processes: readonly ProcessSpec[];
}

export interface ProcessExitInfo {
  name: string;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  logTail: string;
}

export interface SuperviseOptions {
  signal?: AbortSignal;
  onProcessLogs?: (logPaths: readonly string[]) => void;
  onProcessExit?: (info: ProcessExitInfo) => void;
}

/**
 * Runs `target.prepare[]` sequentially, starts `target.processes[]` detached
 * (process-group isolated) without `CI=1`, polls readiness, invokes `fn(processLogPaths)`,
 * and guarantees process-group SIGTERM -> SIGKILL cleanup in `finally`.
 */
export async function withSupervisedProcesses<T>(
  repoDir: string,
  _component: Component | null,
  target: SupervisedProcessTarget,
  resolvedSecrets: Record<string, string>,
  globalEnv: Record<string, string>,
  log: LogFn,
  fn: (processLogPaths: readonly string[]) => Promise<T>,
  options: SuperviseOptions = {},
): Promise<T> {
  const { resolved: resolvedGlobalEnv } = resolveSecretRefsOrThrow(globalEnv, resolvedSecrets);

  for (const prep of target.prepare) {
    const { resolved: prepEnv } = resolveSecretRefsOrThrow(prep.env, resolvedSecrets);
    const mergedEnv: Record<string, string | undefined> = {
      ...resolvedGlobalEnv,
      ...prepEnv,
      CI: prepEnv.CI ?? resolvedGlobalEnv.CI,
    };
    const cwd = prep.cwd ? resolveSafeRepoPath(repoDir, prep.cwd) : path.resolve(repoDir);
    log(`$ ${prep.command} (prepare: ${prep.name})`, "system");
    const res = await runShell(prep.command, {
      cwd,
      env: mergedEnv,
      timeoutMs: (prep.timeoutSec ?? 600) * 1000,
      signal: options.signal,
      onLine: (line, stream) => log(line, stream),
    });
    if (res.timedOut) {
      throw new Error(`Prepare command "${prep.name}" timed out`);
    }
    if (res.exitCode !== 0) {
      if (prep.optional) {
        log(`[warn] Optional prepare command "${prep.name}" failed (exit ${res.exitCode})`, "system");
        continue;
      }
      throw new Error(`Prepare command "${prep.name}" failed (exit ${res.exitCode}): ${tailText(res.stderr || res.stdout, 2000)}`);
    }
  }

  const spawned: SpawnedProcess[] = [];
  const logPaths: string[] = [];
  let tearingDown = false;

  try {
    for (const procSpec of target.processes) {
      const { resolved: procResolvedEnv } = resolveSecretRefsOrThrow(procSpec.env, resolvedSecrets);
      const procEnv = buildProcessEnv(resolvedGlobalEnv, procResolvedEnv);
      const cwd = procSpec.cwd ? resolveSafeRepoPath(repoDir, procSpec.cwd) : path.resolve(repoDir);
      const logPath = path.join(os.tmpdir(), `sdlc-proc-${sanitizeName(procSpec.name)}-${randomUUID().slice(0, 8)}.log`);
      const logFd = fs.openSync(logPath, "w");

      log(`Starting process "${procSpec.name}": ${procSpec.command} (log: ${logPath})`, "system");
      let child: ChildProcess;
      try {
        child = spawn("bash", ["-lc", procSpec.command], {
          cwd,
          env: procEnv,
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
        });
      } finally {
        fs.closeSync(logFd);
      }

      const record: SpawnedProcess = {
        spec: procSpec,
        child,
        logPath,
        exited: false,
        exitCode: null,
        exitSignal: null,
      };
      child.on("exit", (code, sig) => {
        record.exited = true;
        record.exitCode = code;
        record.exitSignal = sig;
        if (!tearingDown) {
          options.onProcessExit?.({
            name: procSpec.name,
            exitCode: code,
            exitSignal: sig,
            logTail: readLogTail(logPath),
          });
        }
      });
      child.on("error", () => {
        record.exited = true;
      });

      spawned.push(record);
      logPaths.push(logPath);
      options.onProcessLogs?.(logPaths);

      await waitForProcessReady(record, procEnv, log, options.signal);
    }

    return await fn(logPaths);
  } finally {
    tearingDown = true;
    for (let i = spawned.length - 1; i >= 0; i -= 1) {
      const proc = spawned[i];
      if (proc) {
        await stopProcessGroup(proc);
      }
    }
  }
}

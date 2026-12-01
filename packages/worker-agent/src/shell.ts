import { spawn } from "node:child_process";

export type OutputStream = "stdout" | "stderr";

export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string, stream: OutputStream) => void;
}

export interface RunCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

function buildChildEnv(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  if (!overrides) return { ...process.env };
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback to killing the direct child if process group no longer exists.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Runs a binary with explicit args, streaming line callbacks, optional stdin,
 * timeout enforcement, and process-group SIGTERM -> SIGKILL cleanup.
 */
export function runCommand(
  bin: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(bin, [...args], {
      cwd: options.cwd,
      env: buildChildEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const pending: Record<OutputStream, string> = { stdout: "", stderr: "" };

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const terminate = (reason: "timeout" | "abort"): void => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      else cancelled = true;
      killProcessGroup(child.pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
        }, 2000);
      }
    };

    const onAbort = (): void => terminate("abort");
    if (options.signal) {
      if (options.signal.aborted) {
        terminate("abort");
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timeoutTimer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => terminate("timeout"), options.timeoutMs)
        : null;

    const cleanupTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onData = (stream: OutputStream) => (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (!options.onLine) return;
      pending[stream] += text;
      let idx: number;
      while ((idx = pending[stream].indexOf("\n")) >= 0) {
        const line = pending[stream].slice(0, idx).replace(/\r$/, "");
        pending[stream] = pending[stream].slice(idx + 1);
        options.onLine(line, stream);
      }
    };

    child.stdout?.on("data", onData("stdout"));
    child.stderr?.on("data", onData("stderr"));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (options.onLine) {
        for (const stream of ["stdout", "stderr"] as const) {
          if (pending[stream].length > 0) {
            options.onLine(pending[stream].replace(/\r$/, ""), stream);
            pending[stream] = "";
          }
        }
      }
      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt,
      });
    });

    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin ?? "");
  });
}

/** Runs a shell command via `bash -lc`. */
export function runShell(command: string, options: RunCommandOptions = {}): Promise<RunCommandResult> {
  return runCommand("bash", ["-lc", command], options);
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellQuoteIfNeeded(value: string): string {
  return /^[A-Za-z0-9_\-./:=@]+$/.test(value) ? value : shellQuote(value);
}

export function tailText(text: string, maxChars = 8000): string {
  if (text.length <= maxChars) return text;
  return text.slice(-maxChars);
}

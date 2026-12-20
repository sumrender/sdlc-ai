import { spawn } from "node:child_process";
import { buildChildEnv } from "./child-env.js";

export type OutputStream = "stdout" | "stderr";

/** Default retention cap for `runShell` (arbitrary project commands with unbounded output). */
const DEFAULT_SHELL_MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const OUTPUT_TRUNCATED_MARKER = "\n...[output truncated]";

/** Appends `chunk` to `current`, truncating (with a marker) once `max` characters are retained. */
function appendCapped(current: string, chunk: string, max: number): { text: string; truncated: boolean } {
  const remaining = max - current.length;
  if (chunk.length <= remaining) return { text: current + chunk, truncated: false };
  return { text: current + chunk.slice(0, Math.max(0, remaining)) + OUTPUT_TRUNCATED_MARKER, truncated: true };
}

export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string, stream: OutputStream) => void;
  /**
   * Maximum characters retained in memory per stream (`stdout` / `stderr`). `runCommand` retains
   * everything by default because callers parse or secret-scan its output (`git diff --cached`,
   * `git status -z`); `runShell` defaults to 2MB.
   */
  maxOutputChars?: number;
}

export interface RunCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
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

    const maxOutputChars = options.maxOutputChars ?? Number.POSITIVE_INFINITY;
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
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
      if (stream === "stdout") {
        if (!stdoutTruncated) {
          const next = appendCapped(stdout, text, maxOutputChars);
          stdout = next.text;
          stdoutTruncated = next.truncated;
        }
      } else if (!stderrTruncated) {
        const next = appendCapped(stderr, text, maxOutputChars);
        stderr = next.text;
        stderrTruncated = next.truncated;
      }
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
  return runCommand("bash", ["-lc", command], {
    ...options,
    maxOutputChars: options.maxOutputChars ?? DEFAULT_SHELL_MAX_OUTPUT_CHARS,
  });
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

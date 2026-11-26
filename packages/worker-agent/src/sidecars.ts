import net from "node:net";
import { resolveEnvTemplate, resolveSecretRefsOrThrow, type Sidecar } from "@sdlc-ai/shared";
import type { LogFn } from "./client.js";
import { runShell } from "./shell.js";

export interface WaitForSidecarsOptions {
  host?: string;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function waitForSidecars(
  sidecars: readonly Sidecar[],
  resolvedSecrets: Record<string, string>,
  log: LogFn,
  options: WaitForSidecarsOptions = {},
): Promise<void> {
  if (sidecars.length === 0) return;

  const host = options.host ?? "127.0.0.1";
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  for (const sidecar of sidecars) {
    const deadline = Date.now() + sidecar.readyTimeoutSec * 1000;
    log(`Waiting for sidecar "${sidecar.name}" (ports: ${sidecar.ports.join(", ")})...`, "system");

    for (const port of sidecar.ports) {
      while (true) {
        if (options.signal?.aborted) {
          throw new Error(`Aborted while waiting for sidecar "${sidecar.name}" port ${port}`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Sidecar "${sidecar.name}" did not accept TCP connections on ${host}:${port} within ${sidecar.readyTimeoutSec}s`,
          );
        }
        const ok = await probeTcpPort(host, port, Math.min(1000, remaining));
        if (ok) break;
        await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
      }
    }

    if (sidecar.readyCmd && sidecar.readyCmd.trim().length > 0) {
      const { resolved: sidecarEnv } = resolveSecretRefsOrThrow(sidecar.env, resolvedSecrets);
      const readyCmd = resolveEnvTemplate(sidecar.readyCmd, resolvedSecrets);
      let lastDetail = "";

      while (true) {
        if (options.signal?.aborted) {
          throw new Error(`Aborted while waiting for sidecar "${sidecar.name}" readyCmd`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Sidecar "${sidecar.name}" readyCmd did not succeed within ${sidecar.readyTimeoutSec}s: ${lastDetail}`,
          );
        }
        const res = await runShell(readyCmd, {
          env: sidecarEnv,
          timeoutMs: Math.min(5000, remaining),
          signal: options.signal,
        });
        if (res.exitCode === 0) break;
        lastDetail = (res.stderr || res.stdout || `exit code ${res.exitCode}`).trim().slice(-500);
        await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
      }
    }

    log(`Sidecar "${sidecar.name}" is ready`, "system");
  }
}

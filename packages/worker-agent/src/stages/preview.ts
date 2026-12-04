import fs from "node:fs";
import net from "node:net";
import {
  PREVIEW_BRIDGE_PORT,
  type Component,
  type ProjectConfigV3,
} from "@sdlc-ai/shared";
import { postPreviewReady, type PreviewReadyPayload } from "../client.js";
import { withEnvFiles } from "../env-files.js";
import { withSupervisedProcesses, type ProcessExitInfo } from "../process-supervisor.js";
import {
  collectEnvFiles,
  resolveComponentsWithDeps,
  type StageContext,
  type StageOutcome,
} from "./common.js";

export function resolvePreviewComponents(config: ProjectConfigV3): Component[] {
  const preview = config.preview;
  if (preview?.setupComponents && preview.setupComponents.length > 0) {
    return resolveComponentsWithDeps(config, preview.setupComponents);
  }
  if (preview?.componentId) {
    return resolveComponentsWithDeps(config, [preview.componentId]);
  }
  return resolveComponentsWithDeps(config, []);
}

export interface PreviewTcpBridge {
  server: net.Server;
  port: number;
  close: () => Promise<void>;
}

export async function startPreviewTcpBridge(
  targetPort: number,
  listenPort = PREVIEW_BRIDGE_PORT,
  targetHost = "127.0.0.1",
): Promise<PreviewTcpBridge> {
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((inbound) => {
    const upstream = net.connect({ host: targetHost, port: targetPort });
    activeSockets.add(inbound);
    activeSockets.add(upstream);

    const cleanup = () => {
      activeSockets.delete(inbound);
      activeSockets.delete(upstream);
      if (!inbound.destroyed) inbound.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    inbound.on("error", cleanup);
    upstream.on("error", cleanup);
    inbound.on("close", cleanup);
    upstream.on("close", cleanup);

    inbound.pipe(upstream);
    upstream.pipe(inbound);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(listenPort, "0.0.0.0");
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : listenPort;

  const close = async (): Promise<void> => {
    for (const sock of activeSockets) {
      if (!sock.destroyed) sock.destroy();
    }
    activeSockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { server, port: actualPort, close };
}

export interface RunPreviewStageOptions {
  bridgePort?: number;
  notifyReady?: (url: string, token: string, payload: PreviewReadyPayload) => Promise<void>;
}

export async function runPreviewStage(
  ctx: StageContext,
  options: RunPreviewStageOptions = {},
): Promise<StageOutcome> {
  const { spec, runToken, repoDir, log, signal } = ctx;
  const preview = spec.config.preview;
  if (!preview || !preview.enabled) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "Project config does not have an enabled preview block",
    };
  }
  if (!spec.previewReadyUrl) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "RunSpec is missing previewReadyUrl",
    };
  }

  const readyUrl = spec.previewReadyUrl;
  const notifyReady = options.notifyReady ?? postPreviewReady;
  const targetComponents = resolvePreviewComponents(spec.config);
  const envFiles = collectEnvFiles(targetComponents);
  const desiredBridgePort = options.bridgePort ?? PREVIEW_BRIDGE_PORT;
  let capturedProcessLogs: readonly string[] = [];
  let handleCrash: ((info: ProcessExitInfo) => void) | null = null;
  let earlyCrash: ProcessExitInfo | null = null;

  try {
    return await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async () => {
      return withSupervisedProcesses(
        repoDir,
        null,
        { prepare: preview.prepare, processes: preview.processes },
        spec.resolvedSecrets,
        spec.config.runtime.env,
        log,
        async () => {
          if (earlyCrash) {
            return {
              status: "FAILED" as const,
              exitCode: earlyCrash.exitCode ?? 1,
              error: `Preview process "${earlyCrash.name}" exited during startup`,
            };
          }
          if (signal.aborted) {
            return {
              status: "CANCELLED" as const,
              exitCode: 0,
              error: null,
            };
          }

          const bridge = await startPreviewTcpBridge(preview.expose.port, desiredBridgePort);
          try {
            log(
              `Preview TCP bridge listening on 0.0.0.0:${bridge.port} -> 127.0.0.1:${preview.expose.port}`,
              "system",
            );
            await notifyReady(readyUrl, runToken, {
              targetPort: preview.expose.port,
              bridgePort: bridge.port,
            });
            log("Preview is ready", "system");

            const outcome = await new Promise<StageOutcome>((resolve) => {
              let settled = false;
              let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

              const cleanup = () => {
                signal.removeEventListener("abort", onAbort);
                if (timeoutTimer) {
                  clearTimeout(timeoutTimer);
                  timeoutTimer = null;
                }
                handleCrash = null;
              };

              const finish = (res: StageOutcome) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(res);
              };

              const onAbort = () => {
                finish({
                  status: "CANCELLED",
                  exitCode: 0,
                  error: null,
                });
              };

              handleCrash = (info) => {
                const detail = `Preview process "${info.name}" exited unexpectedly (code=${info.exitCode ?? "null"}, signal=${info.exitSignal ?? "null"})`;
                log(`${detail}\n${info.logTail}`, "stderr", info.name);
                finish({
                  status: "FAILED",
                  exitCode: info.exitCode ?? 1,
                  error: detail,
                });
              };

              if (signal.aborted) {
                onAbort();
                return;
              }

              signal.addEventListener("abort", onAbort, { once: true });

              if (spec.timeoutSec && spec.timeoutSec > 0) {
                timeoutTimer = setTimeout(() => {
                  finish({
                    status: "CANCELLED",
                    exitCode: 0,
                    error: "Preview lifetime expired",
                  });
                }, spec.timeoutSec * 1000);
                timeoutTimer.unref?.();
              }
            });

            return outcome;
          } finally {
            await bridge.close();
          }
        },
        {
          signal,
          onProcessLogs: (paths) => {
            capturedProcessLogs = paths;
          },
          onProcessLine: ({ name, stream, line }) => {
            log(line, stream, name);
          },
          onProcessExit: (info) => {
            if (handleCrash) {
              handleCrash(info);
            } else {
              earlyCrash = info;
            }
          },
        },
      );
    });
  } catch (err) {
    if (signal.aborted) {
      return {
        status: "CANCELLED",
        exitCode: 0,
        error: null,
      };
    }
    return {
      status: "FAILED",
      exitCode: 1,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    for (const lp of capturedProcessLogs) {
      try {
        fs.unlinkSync(lp);
      } catch {
        // Ignore already-deleted temp process log.
      }
    }
  }
}

import { z } from "zod";
import { stageNeedsRuntimeEnv, topologicalSortComponents, type Component, type RunSpec, type WorkerCompletePayload } from "@sdlc-ai/shared";
import { consumeCredentialEnv } from "./child-env.js";
import { fetchRunSpec, LogBatcher, postComplete } from "./client.js";
import { RunControlMonitor } from "./control.js";
import { runSandboxDaemon } from "./daemon.js";
import { setupRepo } from "./git.js";
import { cleanupSdlcOpenCodeFiles, OpenCodeHarness } from "./harness/opencode.js";
import type { AgentHarness } from "./harness/types.js";
import { LocalProxy } from "./local-proxy.js";
import { runPreflight } from "./preflight.js";
import { waitForSidecars } from "./sidecars.js";
import {
  resolveComponentsWithDeps,
  resolveStageMcpServers,
  resolveVerifyComponents,
  runSetupCommands,
  type StageOutcome,
} from "./stages/common.js";
import { executeStage } from "./stages/execute.js";
import { resolvePreviewComponents } from "./stages/preview.js";
import {
  resolveCacheDir,
  saveWorkspaceHandoff,
  tryRestoreWorkspaceHandoff,
} from "./workspace-handoff.js";

const WORKER_VERSION = "0.0.0";

const WorkerEnvSchema = z.object({
  SDLC_RUN_SPEC_URL: z
    .string()
    .url()
    .refine((val) => {
      const p = new URL(val).protocol;
      return p === "http:" || p === "https:";
    }, "SDLC_RUN_SPEC_URL must be http or https"),
  SDLC_RUN_TOKEN: z.string().min(1),
  SDLC_WORKSPACE_DIR: z.string().min(1).default("/workspace"),
});

function printHelp(): void {
  process.stdout.write(
    [
      `@sdlc-ai/worker-agent ${WORKER_VERSION}`,
      "",
      "Usage:",
      "  node worker-agent.mjs [--version] [--help]",
      "",
      "Required environment variables:",
      "  SDLC_RUN_SPEC_URL    Control-plane RunSpec URL",
      "  SDLC_RUN_TOKEN       Per-run bearer token",
      "",
      "Optional environment variables:",
      "  SDLC_WORKSPACE_DIR   Workspace directory (default: /workspace)",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`@sdlc-ai/worker-agent ${WORKER_VERSION}\n`);
    return 0;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return 0;
  }

  if (process.env.SDLC_SANDBOX_ID?.trim()) {
    return runSandboxDaemon(process.env);
  }

  // Read the run token once and drop it from the environment so no child process
  // (setup/test commands, preview servers, opencode) can inherit it.
  const runTokenFromEnv = consumeCredentialEnv(process.env, "SDLC_RUN_TOKEN");
  const parsedEnv = WorkerEnvSchema.safeParse({
    SDLC_RUN_SPEC_URL: process.env.SDLC_RUN_SPEC_URL,
    SDLC_RUN_TOKEN: runTokenFromEnv,
    SDLC_WORKSPACE_DIR: process.env.SDLC_WORKSPACE_DIR || "/workspace",
  });
  if (!parsedEnv.success) {
    process.stderr.write(`Invalid worker environment: ${parsedEnv.error.message}\n`);
    return 1;
  }

  const { SDLC_RUN_SPEC_URL: specUrl, SDLC_RUN_TOKEN: runToken, SDLC_WORKSPACE_DIR: repoDir } = parsedEnv.data;
  const startedAt = Date.now();

  let spec: RunSpec;
  try {
    spec = await fetchRunSpec(specUrl, runToken);
  } catch (err) {
    process.stderr.write(`Failed to load RunSpec: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const batcher = new LogBatcher({
    runId: spec.runId,
    logUrl: spec.logUrl,
    runToken,
    secrets: Object.values(spec.resolvedSecrets),
  });

  const controller = new AbortController();
  const control = new RunControlMonitor({
    runId: spec.runId,
    controlUrl: spec.controlUrl,
    stateUrl: spec.stateUrl,
    runToken,
    outerController: controller,
    log: batcher.log,
  });
  let signalReceived: NodeJS.Signals | null = null;

  const onSignal = (sig: NodeJS.Signals): void => {
    if (!signalReceived) {
      signalReceived = sig;
      batcher.push(`Received ${sig}; aborting run`, "system");
      controller.abort(new Error(`Aborted by ${sig}`));
    }
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let outcome: StageOutcome = {
    status: "FAILED",
    exitCode: 1,
    error: "Worker terminated unexpectedly",
  };

  // OpenCode never receives the run token: it talks to a loopback proxy with a
  // process-local key, and the proxy attaches the run token on the run-pinned path.
  const mcpStage =
    spec.runKind === "TEST_WRITER"
      ? ("TEST_WRITER" as const)
      : spec.stageKind === "PLANNING" || spec.stageKind === "DEVELOPMENT" || spec.stageKind === "AGENT_REVIEW"
        ? spec.stageKind
        : null;
  const localProxy = new LocalProxy({ llmProxyUrl: spec.llmProxyUrl, mcpProxyUrl: spec.mcpProxyUrl });

  try {
    batcher.push(
      `Starting run ${spec.runId} (stage=${spec.stageId}:${spec.stageKind}, kind=${spec.runKind}, attempt=${spec.attempt})`,
      "system",
    );

    if (stageNeedsRuntimeEnv(spec.stageKind)) {
      await runPreflight(spec.config.runtime, batcher.log, { signal: controller.signal });

      await waitForSidecars(spec.config.runtime.sidecars, spec.resolvedSecrets, batcher.log, {
        signal: controller.signal,
      });
    } else {
      batcher.push(
        `Skipping runtime preflight and sidecars for read-only stage ${spec.stageKind}`,
        "system",
      );
    }

    const cacheDir = resolveCacheDir();
    const runtimeImage = spec.config.runtime.image;
    let restoredSetupIds: string[] | null = null;

    if (
      ((spec.stageKind === "VERIFY_COMPONENT" && spec.runKind === "VERIFY" && spec.verifyComponentId) ||
        spec.runKind === "PREVIEW") &&
      spec.repo.headSha
    ) {
      const handoff = await tryRestoreWorkspaceHandoff({
        cacheDir,
        repoDir,
        taskId: spec.taskId,
        expectedHeadSha: spec.repo.headSha,
        runtimeImage,
        gitProxyUrl: spec.gitProxyUrl,
        log: batcher.log,
        signal: controller.signal,
      });
      if (handoff.restored) {
        restoredSetupIds = handoff.setupComponentIds;
      }
    }

    if (restoredSetupIds === null) {
      if (spec.runKind === "STANDALONE_E2E" || (spec.runKind === "PREVIEW" && spec.repo.ref)) {
        const targetRef = spec.repo.ref ?? spec.repo.branchName ?? spec.repo.defaultBranch;
        batcher.push(
          `Setting up repository (${spec.repo.owner}/${spec.repo.repo}, ref=${targetRef}${spec.repo.headSha ? `, sha=${spec.repo.headSha.slice(0, 8)}` : ""})`,
          "system",
        );
        await setupRepo({
          gitProxyUrl: spec.gitProxyUrl,
          runToken,
          defaultBranch: spec.repo.defaultBranch,
          branchName: spec.repo.branchName,
          ref: targetRef,
          commitSha: spec.repo.headSha ?? null,
          checkoutMode: "ref",
          cwd: repoDir,
          signal: controller.signal,
        });
      } else {
        const checkoutMode = spec.stageKind === "PLANNING" ? "default" : "branch";
        batcher.push(
          `Setting up repository (${spec.repo.owner}/${spec.repo.repo}, mode=${checkoutMode})`,
          "system",
        );
        await setupRepo({
          gitProxyUrl: spec.gitProxyUrl,
          runToken,
          defaultBranch: spec.repo.defaultBranch,
          branchName: spec.repo.branchName,
          checkoutMode,
          cwd: repoDir,
          signal: controller.signal,
        });
      }
    }

    let executedSetupComponents: Component[] = [];
    if (stageNeedsRuntimeEnv(spec.stageKind)) {
      const setupComponents =
        spec.runKind === "PREVIEW"
          ? resolvePreviewComponents(spec.config)
          : spec.runKind === "STANDALONE_E2E"
            ? (() => {
                const neededIds = new Set<string>();
                for (const targetId of spec.e2eOptions?.componentIds ?? []) {
                  for (const comp of resolveVerifyComponents(spec.config, targetId)) {
                    neededIds.add(comp.id);
                  }
                }
                return topologicalSortComponents(spec.config.components).filter((c) => neededIds.has(c.id));
              })()
            : spec.stageKind === "VERIFY_COMPONENT" && spec.verifyComponentId
              ? resolveVerifyComponents(spec.config, spec.verifyComponentId)
              : resolveComponentsWithDeps(spec.config, spec.componentIds);

      if (restoredSetupIds !== null) {
        const covered = new Set(restoredSetupIds);
        const uncovered = setupComponents.filter((c) => !covered.has(c.id));
        if (uncovered.length > 0) {
          await runSetupCommands(spec, repoDir, uncovered, batcher.log, controller.signal, {
            skipGlobalSetup: restoredSetupIds.length > 0,
          });
        } else {
          batcher.push("Setup skipped (workspace handoff covered all verify components)", "system");
        }
        executedSetupComponents = setupComponents;
      } else {
        await runSetupCommands(spec, repoDir, setupComponents, batcher.log, controller.signal);
        executedSetupComponents = setupComponents;
      }
    }

    control.start();
    await localProxy.start();
    localProxy.registerRun({
      runId: spec.runId,
      stageKind: spec.stageKind,
      runToken,
      allowedMcpServers: new Set(mcpStage ? resolveStageMcpServers(spec, mcpStage).map((s) => s.id) : []),
    });
    const openCode = new OpenCodeHarness();
    const harness: AgentHarness = {
      run: (options) =>
        openCode.run({
          ...options,
          llmProxyUrl: localProxy.llmBaseUrlForRun(spec.runId),
          mcpProxyUrl: options.mcpProxyUrl ? localProxy.mcpBaseUrl : undefined,
          runToken: localProxy.localApiKey,
          secrets: [...(options.secrets ?? []), runToken],
        }),
    };
    outcome = await executeStage({
      spec,
      runToken,
      repoDir,
      harness,
      log: batcher.log,
      signal: controller.signal,
      control,
    });

    if (
      spec.stageKind === "DEVELOPMENT" &&
      outcome.status === "COMPLETED" &&
      outcome.commitSha &&
      /^[0-9a-f]{40}$/i.test(outcome.commitSha)
    ) {
      await saveWorkspaceHandoff({
        cacheDir,
        repoDir,
        taskId: spec.taskId,
        commitSha: outcome.commitSha,
        runtimeImage,
        setupComponentIds: executedSetupComponents.map((c) => c.id),
        log: batcher.log,
        signal: controller.signal,
      });
    }

    if ((signalReceived || control.isCancelled()) && outcome.status !== "COMPLETED") {
      outcome = {
        ...outcome,
        status: "CANCELLED",
        error: control.getCancelReason() ?? `Run cancelled by ${signalReceived ?? "operator"}`,
      };
    }

    batcher.push(`Run finished with status=${outcome.status} (exitCode=${outcome.exitCode ?? "null"})`, "system");
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = batcher.redact(rawMsg);
    if (signalReceived || controller.signal.aborted) {
      outcome = {
        status: "CANCELLED",
        exitCode: 1,
        error: cleanMsg || `Run cancelled by ${signalReceived ?? "abort"}`,
      };
    } else {
      outcome = {
        status: "FAILED",
        exitCode: 1,
        error: cleanMsg,
      };
    }
    batcher.push(`ERROR: ${outcome.error}`, "stderr");
  } finally {
    control.stop();
    void localProxy.stop().catch(() => undefined);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);

    try {
      await cleanupSdlcOpenCodeFiles(repoDir);
    } catch {
      // Ignore cleanup error.
    }

    await batcher.close();

    const usageFromMonitor = control.getTotalUsage();
    const hasMonitorUsage =
      usageFromMonitor.inputTokens > 0 ||
      usageFromMonitor.outputTokens > 0 ||
      usageFromMonitor.reasoningTokens > 0 ||
      usageFromMonitor.cacheReadTokens > 0 ||
      usageFromMonitor.cacheWriteTokens > 0 ||
      usageFromMonitor.costUsd !== null;

    const payload: WorkerCompletePayload = {
      runId: spec.runId,
      status: outcome.status,
      exitCode: outcome.exitCode,
      error: outcome.error ? batcher.redact(outcome.error) : null,
      opencodeSessionId: outcome.opencodeSessionId ?? control.getSessionId() ?? null,
      durationMs: Math.max(0, Date.now() - startedAt),
      planner: outcome.planner ?? null,
      review: outcome.review ?? null,
      testSummary: outcome.testSummary ?? null,
      commandResults: outcome.commandResults ?? [],
      commitSha: outcome.commitSha ?? null,
      changedFiles: outcome.changedFiles ?? [],
      artifacts: outcome.artifacts ?? [],
      usage: outcome.usage ?? (hasMonitorUsage ? usageFromMonitor : null),
    };

    try {
      // Retries with backoff through a control-plane outage, bounded by the run
      // token's lifetime (a one-shot worker has no token refresh path).
      await postComplete(spec, payload, runToken, {
        onRetry: ({ attempt, delayMs, error }) => {
          process.stderr.write(
            `[worker-agent] postComplete attempt ${attempt} failed: ${batcher.redact(error.message)}; retrying in ${delayMs}ms\n`,
          );
        },
      });
    } catch (postErr) {
      process.stderr.write(
        `[worker-agent] postComplete failed: ${batcher.redact(postErr instanceof Error ? postErr.message : String(postErr))}\n`,
      );
      return 1;
    }
  }

  return outcome.status === "COMPLETED" ? 0 : 1;
}

const exitCode = await main();
process.exit(exitCode);

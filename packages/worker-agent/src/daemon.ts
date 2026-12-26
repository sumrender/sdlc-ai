import os from "node:os";
import path from "node:path";
import {
  SandboxReadyPayloadSchema,
  type AgentSkillDto,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
} from "@sdlc-ai/shared";
import type { LogFn } from "./client.js";
import { CompletionOutbox } from "./completion-outbox.js";
import { createOpenCodeManager, fetchBootstrapSpec, parseDaemonEnv } from "./daemon/bootstrap.js";
import { ControlPlaneLink } from "./daemon/control-plane-link.js";
import { IdleTimer } from "./daemon/idle-timer.js";
import { RunExecutor } from "./daemon/run-executor.js";
import { RunRegistry } from "./daemon/run-registry.js";
import { computeRunWatchdogMs, WATCHDOG_GRACE_MS } from "./daemon/run-watchdog.js";
import { SandboxWorkspace } from "./daemon/workspace.js";
import {
  ensureDetachedWorktree,
  getHeadSha,
  removeWorktree,
  setupRepo,
  syncWorkspaceBranch,
} from "./git.js";
import { OpenCodeServerHarness, type OpenCodeServerManager } from "./harness/opencode-server.js";
import { discoverRepoSkills } from "./harness/skills.js";
import type { AgentHarness } from "./harness/types.js";
import { LocalProxy } from "./local-proxy.js";
import { runPreflight } from "./preflight.js";
import { waitForSidecars } from "./sidecars.js";
import { runSetupCommands } from "./stages/common.js";
import { executeStage } from "./stages/execute.js";
import { TokenRefresher } from "./token-refresher.js";
import {
  resolveCacheDir,
  saveWorkspaceHandoff,
  tryRestoreWorkspaceHandoff,
} from "./workspace-handoff.js";
import { WorktreeLeaseManager } from "./worktree-leases.js";

export { computeRunWatchdogMs } from "./daemon/run-watchdog.js";

const TOKEN_REFRESH_INTERVAL_MS = 40 * 60 * 1000;
/** Tokens live 1h: a refresh that fails (API restarting) is retried quickly, not 40 minutes later. */
const TOKEN_REFRESH_RETRY_MS = 30 * 1000;
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
/** How long a finished run waits inline for its completion to be acknowledged before retrying in the background. */
const COMPLETION_INLINE_WAIT_MS = 5_000;
/** Last-chance delivery window for pending completions during shutdown. */
const COMPLETION_SHUTDOWN_DRAIN_MS = 15_000;

export interface DaemonDeps {
  fetchImpl?: typeof globalThis.fetch;
  harness?: AgentHarness;
  runPreflight?: typeof runPreflight;
  waitForSidecars?: typeof waitForSidecars;
  setupRepo?: typeof setupRepo;
  syncWorkspaceBranch?: typeof syncWorkspaceBranch;
  ensureDetachedWorktree?: typeof ensureDetachedWorktree;
  removeWorktree?: typeof removeWorktree;
  getHeadSha?: typeof getHeadSha;
  runSetupCommands?: typeof runSetupCommands;
  executeStage?: typeof executeStage;
  tryRestoreWorkspaceHandoff?: typeof tryRestoreWorkspaceHandoff;
  saveWorkspaceHandoff?: typeof saveWorkspaceHandoff;
  resolveCacheDir?: typeof resolveCacheDir;
  tokenRefreshIntervalMs?: number;
  tokenRefreshRetryMs?: number;
  heartbeatIntervalMs?: number;
  signal?: AbortSignal;
  /** Directory for daemon state that must survive a daemon restart (pending completions). */
  stateDir?: string;
  /** Completion delivery tuning (tests). */
  completion?: {
    maxWindowMs?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    inlineWaitMs?: number;
    shutdownDrainMs?: number;
  };
  /** Per-run watchdog tuning (tests). */
  watchdog?: {
    computeMs?: (spec: RunSpec) => number;
    graceMs?: number;
  };
}

const systemLog: LogFn = (line, stream = "stdout", source) => {
  const out = stream === "stderr" ? process.stderr : process.stdout;
  const prefix = source ? `[${source}] ` : "[worker-daemon] ";
  out.write(`${prefix}${line}\n`);
};

/** Delivers what it can of the pending completions; the rest stays on disk for a restarted daemon. */
async function drainCompletions(outbox: CompletionOutbox, timeoutMs: number): Promise<void> {
  if (outbox.size > 0) {
    outbox.kick();
    const drained = await outbox.drain(timeoutMs);
    if (!drained) {
      systemLog(
        `Shutting down with undelivered completions kept on disk: ${outbox.pendingRunIds().join(", ")}`,
        "stderr",
      );
    }
  }
  await outbox.stop();
}

export async function runSandboxDaemon(
  envInput: NodeJS.ProcessEnv = process.env,
  deps: DaemonDeps = {},
): Promise<number> {
  const parsedEnv = parseDaemonEnv(envInput);
  if (!parsedEnv.success) {
    process.stderr.write(`[worker-daemon] Invalid sandbox environment: ${parsedEnv.error.message}\n`);
    return 1;
  }
  const {
    SDLC_SANDBOX_ID: sandboxId,
    SDLC_SANDBOX_SPEC_URL: specUrl,
    SDLC_SANDBOX_TOKEN: initialSandboxToken,
    SDLC_WORKSPACE_DIR: repoDir,
  } = parsedEnv.data;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const cacheDir = (deps.resolveCacheDir ?? resolveCacheDir)();

  let bootstrap: SandboxBootstrapSpec;
  try {
    bootstrap = await fetchBootstrapSpec(specUrl, initialSandboxToken, fetchImpl);
  } catch (err) {
    systemLog(`Failed to load SandboxBootstrapSpec: ${err instanceof Error ? err.message : String(err)}`, "stderr");
    return 1;
  }

  /** Aborted once, when shutdown starts; every loop and timer below stops on it. */
  const shutdownController = new AbortController();
  const shutdownSignal = shutdownController.signal;
  const tokenRefresher = new TokenRefresher({
    initialSandboxToken,
    tokenRefreshUrl: bootstrap.tokenRefreshUrl,
    runTokenRefreshUrlTemplate: bootstrap.runTokenRefreshUrlTemplate,
    intervalMs: deps.tokenRefreshIntervalMs ?? TOKEN_REFRESH_INTERVAL_MS,
    retryMs: deps.tokenRefreshRetryMs ?? TOKEN_REFRESH_RETRY_MS,
    fetchImpl,
  });
  const workspace = new SandboxWorkspace({
    repoDir,
    cacheDir,
    bootstrap,
    log: systemLog,
    setupRepo: deps.setupRepo ?? setupRepo,
    syncWorkspaceBranch: deps.syncWorkspaceBranch ?? syncWorkspaceBranch,
    getHeadSha: deps.getHeadSha ?? getHeadSha,
    runSetupCommands: deps.runSetupCommands ?? runSetupCommands,
    tryRestoreWorkspaceHandoff: deps.tryRestoreWorkspaceHandoff ?? tryRestoreWorkspaceHandoff,
    saveWorkspaceHandoff: deps.saveWorkspaceHandoff ?? saveWorkspaceHandoff,
  });
  const localProxy = new LocalProxy({
    llmProxyUrl: bootstrap.llmProxyUrl,
    mcpProxyUrl: bootstrap.mcpProxyUrl,
    getSandboxToken: () => tokenRefresher.getSandboxToken(),
    fetchImpl,
  });

  let openCodeManager: OpenCodeServerManager | null = null;
  let harness: AgentHarness;
  try {
    const { runtime } = bootstrap.config;
    await (deps.runPreflight ?? runPreflight)(runtime, systemLog, { signal: shutdownSignal });
    await (deps.waitForSidecars ?? waitForSidecars)(runtime.sidecars, bootstrap.sidecarSecrets, systemLog, {
      signal: shutdownSignal,
    });
    await workspace.prepare(tokenRefresher.getSandboxToken(), shutdownSignal);
    await localProxy.start();
    if (deps.harness) {
      harness = deps.harness;
    } else {
      openCodeManager = createOpenCodeManager(bootstrap, localProxy, fetchImpl);
      await openCodeManager.ensureStarted();
      harness = new OpenCodeServerHarness(openCodeManager);
    }
  } catch (err) {
    systemLog(`Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`, "stderr");
    await openCodeManager?.stop().catch(() => undefined);
    await localProxy.stop().catch(() => undefined);
    return 1;
  }

  tokenRefresher.startSandboxRefreshLoop();

  const registry = new RunRegistry();
  const worktrees = new WorktreeLeaseManager({
    repoDir,
    sandboxId,
    ensureDetachedWorktree: deps.ensureDetachedWorktree ?? ensureDetachedWorktree,
    removeWorktree: deps.removeWorktree ?? removeWorktree,
  });
  const outbox = new CompletionOutbox({
    stateDir: path.join(
      deps.stateDir ?? (envInput.SDLC_STATE_DIR?.trim() || path.join(os.tmpdir(), "sdlc-worker-state")),
      encodeURIComponent(sandboxId),
      "completions",
    ),
    fetchImpl,
    refreshRunToken: (runId) => tokenRefresher.requestRunToken(runId),
    maxWindowMs: deps.completion?.maxWindowMs,
    baseDelayMs: deps.completion?.baseDelayMs,
    maxDelayMs: deps.completion?.maxDelayMs,
    log: (message) => systemLog(message, "stderr"),
    onSettled: (runId) => {
      registry.markCompleted(runId);
      idleTimer.armIfIdle();
    },
  });
  const idleTimer = new IdleTimer({
    timeoutMs: bootstrap.idleTimeoutSec * 1000,
    // An undelivered completion keeps the sandbox alive: idling out now would lose the result.
    isIdle: () => !shutdownSignal.aborted && registry.activeCount === 0 && outbox.size === 0,
    onIdle: () => initiateShutdown("Idle timeout expired", true),
  });
  const executor = new RunExecutor({
    registry,
    idleTimer,
    workspace,
    worktrees,
    outbox,
    localProxy,
    tokenRefresher,
    harness,
    executeStage: deps.executeStage ?? executeStage,
    fetchImpl,
    log: systemLog,
    completionInlineWaitMs: deps.completion?.inlineWaitMs ?? COMPLETION_INLINE_WAIT_MS,
    computeWatchdogMs: deps.watchdog?.computeMs ?? computeRunWatchdogMs,
    watchdogGraceMs: deps.watchdog?.graceMs ?? WATCHDOG_GRACE_MS,
  });

  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const shutdown = async (reason: string, saveHandoff: boolean): Promise<void> => {
    idleTimer.clear();
    tokenRefresher.stop();
    systemLog(`Shutting down (${reason}, saveHandoff=${saveHandoff})`, "system");
    await registry.cancelAll(reason);
    if (saveHandoff) await workspace.saveHandoff();
    await worktrees.releaseAll();
    await drainCompletions(outbox, deps.completion?.shutdownDrainMs ?? COMPLETION_SHUTDOWN_DRAIN_MS);
    await openCodeManager?.stop().catch(() => undefined);
    await localProxy.stop().catch(() => undefined);
    resolveStopped();
  };
  /** Starts shutdown; later requests are ignored while it is in progress. */
  const initiateShutdown = (reason: string, saveHandoff: boolean): void => {
    if (shutdownSignal.aborted) return;
    shutdownController.abort(new Error(reason));
    void shutdown(reason, saveHandoff);
  };

  const onSignal = (sig: NodeJS.Signals): void => initiateShutdown(`Received ${sig}`, true);
  const onDepAbort = (): void => initiateShutdown("Aborted by caller signal", false);
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  if (deps.signal?.aborted) {
    onDepAbort();
  } else {
    deps.signal?.addEventListener("abort", onDepAbort, { once: true });
  }

  // Resend completions a previous daemon process could not deliver before it exited.
  const restoredCompletions = outbox.restore();
  if (restoredCompletions.length > 0) {
    systemLog(`Resending ${restoredCompletions.length} completion(s) left by a previous daemon: ${restoredCompletions.join(", ")}`, "system");
  }

  const availableSkills: AgentSkillDto[] = openCodeManager
    ? await openCodeManager.listSkillsAndCommands(repoDir).catch(() => discoverRepoSkills(repoDir))
    : discoverRepoSkills(repoDir);
  const link = new ControlPlaneLink({ tokenRefresher, fetchImpl, shutdownSignal, log: systemLog });
  await link.postReady(
    bootstrap.readyUrl,
    SandboxReadyPayloadSchema.parse({
      sandboxId,
      workspaceHeadSha: workspace.headSha,
      setupComponentIds: workspace.setupComponentIds,
      availableSkills,
    }),
  );
  const stopHeartbeat = link.startHeartbeat(
    bootstrap.heartbeatUrl,
    deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    () => ({
      sandboxId,
      // Runs whose completion is still undelivered are reported as active so the
      // control plane does not idle-stop the sandbox before the result lands.
      activeRunIds: [...new Set([...registry.activeRunIds(), ...outbox.pendingRunIds()])],
      workspaceHeadSha: workspace.headSha,
      setupComponentIds: workspace.setupComponentIds,
    }),
  );
  idleTimer.armIfIdle();

  const onCommand = (cmd: SandboxCommand): void => {
    switch (cmd.type) {
      case "START_RUN":
        if (!shutdownSignal.aborted) executor.start(cmd);
        break;
      case "RUN_CONTROL":
        executor.control(cmd);
        break;
      case "SHUTDOWN":
        initiateShutdown(cmd.reason, cmd.saveHandoff);
        break;
    }
  };
  const commandStream = link.streamCommands(bootstrap.streamUrl, onCommand);

  await stopped;
  stopHeartbeat();
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  deps.signal?.removeEventListener("abort", onDepAbort);
  await commandStream.catch(() => undefined);
  return 0;
}

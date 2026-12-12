import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SandboxBootstrapSpecSchema,
  SandboxCommandSchema,
  SandboxHeartbeatPayloadSchema,
  SandboxReadyPayloadSchema,
  SandboxTokenRefreshResponseSchema,
  stageNeedsRuntimeEnv,
  type AgentSkillDto,
  type AgentSkillKind,
  type ChatDeliveryMode,
  type Component,
  type ProjectConfigV3,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
  type WorkerCompletePayload,
} from "@sdlc-ai/shared";
import { z } from "zod";
import { consumeCredentialEnv } from "./child-env.js";
import {
  ChatBatcher,
  fetchRunSpec,
  LogBatcher,
  type LogFn,
  type RunTokenRefreshResult,
} from "./client.js";
import { CompletionOutbox } from "./completion-outbox.js";
import { RunControlMonitor } from "./control.js";
import {
  ensureDetachedWorktree,
  getHeadSha,
  removeWorktree,
  setupRepo,
  syncWorkspaceBranch,
} from "./git.js";
import { cleanupSdlcOpenCodeFiles } from "./harness/opencode.js";
import { OpenCodeServerHarness, OpenCodeServerManager } from "./harness/opencode-server.js";
import { discoverRepoSkills } from "./harness/skills.js";
import type { AgentHarness, HarnessMcpServerEntry, HarnessProviderEntry } from "./harness/types.js";
import { LocalProxy } from "./local-proxy.js";
import { runPreflight } from "./preflight.js";
import { waitForSidecars } from "./sidecars.js";
import {
  resolveComponentsWithDeps,
  resolveStageMcpServers,
  resolveVerifyComponents,
  runSetupCommands,
  type StageContext,
  type StageOutcome,
} from "./stages/common.js";
import { executeStage } from "./stages/execute.js";
import { resolvePreviewComponents } from "./stages/preview.js";
import {
  resolveCacheDir,
  saveWorkspaceHandoff,
  tryRestoreWorkspaceHandoff,
} from "./workspace-handoff.js";

const TOKEN_REFRESH_INTERVAL_MS = 40 * 60 * 1000;
/** Tokens live 1h: a refresh that fails (API restarting) is retried quickly, not 40 minutes later. */
const TOKEN_REFRESH_RETRY_MS = 30 * 1000;
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const BOOTSTRAP_MAX_ATTEMPTS = 6;
/** How long a finished run waits inline for its completion to be acknowledged before retrying in the background. */
const COMPLETION_INLINE_WAIT_MS = 5_000;
/** Last-chance delivery window for pending completions during shutdown. */
const COMPLETION_SHUTDOWN_DRAIN_MS = 15_000;
/** Time a run gets to unwind after its watchdog aborts it before it is evicted. */
const WATCHDOG_GRACE_MS = 60_000;
const MINUTE_MS = 60_000;

/**
 * Upper bound on how long a run may stay active, derived from its configured
 * timeout. It is deliberately generous (a stage may chain several agent turns,
 * setup commands and fix loops, each with the configured timeout): the watchdog
 * exists to reclaim runs that are stuck, not to enforce the stage timeout.
 * Time spent paused by an operator is not counted.
 */
export function computeRunWatchdogMs(
  spec: Pick<RunSpec, "runKind" | "stageKind" | "timeoutSec" | "config">,
): number {
  const explicitMs = spec.timeoutSec ? spec.timeoutSec * 1000 : null;
  const timeouts = spec.config.agent.timeoutMin;
  if (spec.runKind === "PREVIEW") {
    // Previews are long-lived by design and normally ended by the control plane.
    return explicitMs !== null ? explicitMs + 10 * MINUTE_MS : 24 * 60 * MINUTE_MS;
  }
  if (spec.runKind === "TEST_WRITER") {
    return (explicitMs ?? timeouts.testWriter * MINUTE_MS) * 4 + 30 * MINUTE_MS;
  }
  switch (spec.stageKind) {
    case "DEVELOPMENT":
      return (explicitMs ?? timeouts.development * MINUTE_MS) * 4 + 30 * MINUTE_MS;
    case "PLANNING":
      return (explicitMs ?? timeouts.planning * MINUTE_MS) * 2 + 15 * MINUTE_MS;
    case "AGENT_REVIEW":
      return (explicitMs ?? timeouts.review * MINUTE_MS) * 2 + 15 * MINUTE_MS;
    default:
      // Verify / command-gate / e2e: test commands plus dependency setup.
      return explicitMs !== null ? explicitMs + 60 * MINUTE_MS : 6 * 60 * MINUTE_MS;
  }
}

const DaemonEnvSchema = z.object({
  SDLC_SANDBOX_ID: z.string().min(1),
  SDLC_SANDBOX_SPEC_URL: z
    .string()
    .url()
    .refine((val) => {
      const p = new URL(val).protocol;
      return p === "http:" || p === "https:";
    }, "SDLC_SANDBOX_SPEC_URL must be http or https"),
  SDLC_SANDBOX_TOKEN: z.string().min(1),
  SDLC_WORKSPACE_DIR: z.string().min(1).default("/workspace"),
});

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

interface ActiveRunEntry {
  runId: string;
  runKind: RunSpec["runKind"];
  stageKind: RunSpec["stageKind"];
  controller: AbortController;
  control: RunControlMonitor;
  batcher: LogBatcher | null;
  refreshTimer: ReturnType<typeof setInterval> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  /** Set when the watchdog aborted the run for exceeding its time budget. */
  watchdogReason: string | null;
  /** Set when the run ignored the abort and was force-removed from `activeRuns`. */
  evicted: boolean;
  donePromise: Promise<void>;
}

interface WorktreeLeaseEntry {
  key: string;
  path: string;
  refs: number;
  creating?: Promise<string>;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchBootstrapSpec(
  specUrl: string,
  sandboxToken: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<SandboxBootstrapSpec> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= BOOTSTRAP_MAX_ATTEMPTS; attempt += 1) {
    let response: Response | null = null;
    try {
      response = await fetchImpl(specUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${sandboxToken}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (response) {
      if (response.ok) {
        const raw: unknown = await response.json();
        return SandboxBootstrapSpecSchema.parse(raw);
      }
      const body = await response.text().catch(() => "");
      const error = new Error(
        `Failed to fetch SandboxBootstrapSpec (${response.status}): ${body.slice(0, 500)}`,
      );
      if (response.status < 500) throw error;
      lastError = error;
    }

    if (attempt < BOOTSTRAP_MAX_ATTEMPTS) {
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
  throw lastError ?? new Error("Failed to fetch SandboxBootstrapSpec");
}

function buildConfigProviders(config: ProjectConfigV3): Record<string, HarnessProviderEntry> {
  const providers: Record<string, HarnessProviderEntry> = {};
  for (const [id, entry] of Object.entries(config.agent.providers)) {
    providers[id] = {
      baseUrl: entry.baseUrl,
      apiKeySecret: entry.apiKeySecret,
    };
  }
  return providers;
}

function buildRemoteConfigMcpServers(config: ProjectConfigV3): HarnessMcpServerEntry[] {
  const servers: HarnessMcpServerEntry[] = [];
  for (const srv of config.agent.mcpServers) {
    if (srv.type === "remote") {
      servers.push({
        type: "remote",
        id: srv.id,
        name: srv.name,
        timeoutMs: srv.timeoutMs,
      });
    }
  }
  return servers;
}

function buildRunUrlTemplate(template: string, runId: string): string {
  return template.replace(":runId", encodeURIComponent(runId));
}

export async function runSandboxDaemon(
  envInput: NodeJS.ProcessEnv = process.env,
  deps: DaemonDeps = {},
): Promise<number> {
  // The sandbox token is read once and then removed from the environment (and the
  // bootstrap-provided token file is deleted) so it only exists in daemon memory:
  // nothing spawned from here on can inherit or read it.
  const sandboxTokenFromEnv = consumeCredentialEnv(envInput, "SDLC_SANDBOX_TOKEN");
  const parsedEnv = DaemonEnvSchema.safeParse({
    SDLC_SANDBOX_ID: envInput.SDLC_SANDBOX_ID,
    SDLC_SANDBOX_SPEC_URL: envInput.SDLC_SANDBOX_SPEC_URL,
    SDLC_SANDBOX_TOKEN: sandboxTokenFromEnv,
    SDLC_WORKSPACE_DIR: envInput.SDLC_WORKSPACE_DIR || "/workspace",
  });
  if (!parsedEnv.success) {
    process.stderr.write(`[worker-daemon] Invalid sandbox environment: ${parsedEnv.error.message}\n`);
    return 1;
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const doPreflight = deps.runPreflight ?? runPreflight;
  const doWaitSidecars = deps.waitForSidecars ?? waitForSidecars;
  const doSetupRepo = deps.setupRepo ?? setupRepo;
  const doSyncBranch = deps.syncWorkspaceBranch ?? syncWorkspaceBranch;
  const doEnsureWorktree = deps.ensureDetachedWorktree ?? ensureDetachedWorktree;
  const doRemoveWorktree = deps.removeWorktree ?? removeWorktree;
  const doGetHeadSha = deps.getHeadSha ?? getHeadSha;
  const doRunSetup = deps.runSetupCommands ?? runSetupCommands;
  const doExecuteStage = deps.executeStage ?? executeStage;
  const doRestoreHandoff = deps.tryRestoreWorkspaceHandoff ?? tryRestoreWorkspaceHandoff;
  const doSaveHandoff = deps.saveWorkspaceHandoff ?? saveWorkspaceHandoff;
  const cacheDir = (deps.resolveCacheDir ?? resolveCacheDir)();

  const {
    SDLC_SANDBOX_ID: sandboxId,
    SDLC_SANDBOX_SPEC_URL: specUrl,
    SDLC_WORKSPACE_DIR: repoDir,
  } = parsedEnv.data;
  let sandboxToken = parsedEnv.data.SDLC_SANDBOX_TOKEN;

  const systemLog: LogFn = (line, stream = "stdout", source) => {
    const out = stream === "stderr" ? process.stderr : process.stdout;
    const prefix = source ? `[${source}] ` : "[worker-daemon] ";
    out.write(`${prefix}${line}\n`);
  };

  const bootController = new AbortController();
  let bootstrap: SandboxBootstrapSpec;
  try {
    bootstrap = await fetchBootstrapSpec(specUrl, sandboxToken, fetchImpl);
  } catch (err) {
    systemLog(`Failed to load SandboxBootstrapSpec: ${err instanceof Error ? err.message : String(err)}`, "stderr");
    return 1;
  }

  const activeRuns = new Map<string, ActiveRunEntry>();
  const earlyCommands = new Map<
    string,
    Array<{
      id?: string;
      kind: "PAUSE" | "RESUME" | "STEER" | "PAUSE_AND_STEER" | "CANCEL";
      message?: string | null;
      delivery?: ChatDeliveryMode | null;
      skillName?: string | null;
      skillKind?: AgentSkillKind | null;
    }>
  >();
  const completedRunIds = new Set<string>();
  const installedSetupIds = new Set<string>();
  const worktreeLeases = new Map<string, WorktreeLeaseEntry>();
  let workspaceHeadSha: string | null = bootstrap.repo.headSha ?? null;
  let savedHandoffSha: string | null = null;
  let handoffDirty = false;
  let shuttingDown = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let workspaceMutex: Promise<void> = Promise.resolve();
  let exitResolver: ((code: number) => void) | null = null;
  const daemonDonePromise = new Promise<number>((resolve) => {
    exitResolver = resolve;
  });

  const localProxy = new LocalProxy({
    llmProxyUrl: bootstrap.llmProxyUrl,
    mcpProxyUrl: bootstrap.mcpProxyUrl,
    getSandboxToken: () => sandboxToken,
    fetchImpl,
  });

  let openCodeManager: OpenCodeServerManager | null = null;
  let harness: AgentHarness;

  try {
    await doPreflight(bootstrap.config.runtime, systemLog, { signal: bootController.signal });
    await doWaitSidecars(bootstrap.config.runtime.sidecars, bootstrap.sidecarSecrets, systemLog, {
      signal: bootController.signal,
    });

    let restored = false;
    if (bootstrap.repo.headSha) {
      const handoff = await doRestoreHandoff({
        cacheDir,
        repoDir,
        taskId: bootstrap.taskId,
        expectedHeadSha: bootstrap.repo.headSha,
        runtimeImage: bootstrap.config.runtime.image,
        gitProxyUrl: bootstrap.gitProxyUrl,
        log: systemLog,
        signal: bootController.signal,
      });
      if (handoff.restored) {
        restored = true;
        savedHandoffSha = bootstrap.repo.headSha.toLowerCase();
        for (const id of handoff.setupComponentIds) {
          installedSetupIds.add(id);
        }
      }
    }

    if (!restored) {
      const checkoutMode = bootstrap.repo.branchName ? "branch" : "default";
      systemLog(
        `Setting up repository (${bootstrap.repo.owner}/${bootstrap.repo.repo}, mode=${checkoutMode})`,
        "system",
      );
      await doSetupRepo({
        gitProxyUrl: bootstrap.gitProxyUrl,
        runToken: sandboxToken,
        defaultBranch: bootstrap.repo.defaultBranch,
        branchName: bootstrap.repo.branchName,
        checkoutMode,
        cwd: repoDir,
        signal: bootController.signal,
      });
    }

    workspaceHeadSha = (await doGetHeadSha(repoDir, bootController.signal)) ?? workspaceHeadSha;

    await localProxy.start();
    if (deps.harness) {
      harness = deps.harness;
    } else {
      openCodeManager = new OpenCodeServerManager({
        configSpec: {
          models: [bootstrap.config.agent.models.developer, bootstrap.config.agent.models.fast],
          llmProxyUrl: localProxy.llmBaseUrl,
          localApiKey: localProxy.localApiKey,
          providers: buildConfigProviders(bootstrap.config),
          mcpProxyUrl: bootstrap.mcpProxyUrl ? localProxy.mcpBaseUrl : undefined,
          mcpServers: buildRemoteConfigMcpServers(bootstrap.config),
        },
        fetchImpl,
      });
      await openCodeManager.ensureStarted();
      harness = new OpenCodeServerHarness(openCodeManager);
    }
  } catch (err) {
    systemLog(`Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`, "stderr");
    await openCodeManager?.stop().catch(() => undefined);
    await localProxy.stop().catch(() => undefined);
    return 1;
  }

  const tokenRefreshIntervalMs = deps.tokenRefreshIntervalMs ?? TOKEN_REFRESH_INTERVAL_MS;
  const tokenRefreshRetryMs = Math.min(deps.tokenRefreshRetryMs ?? TOKEN_REFRESH_RETRY_MS, tokenRefreshIntervalMs);

  const refreshSandboxTokenOnce = async (): Promise<"ok" | "refused" | "unavailable"> => {
    try {
      const res = await fetchImpl(bootstrap.tokenRefreshUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${sandboxToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return res.status === 401 || res.status === 403 || res.status === 404 ? "refused" : "unavailable";
      }
      const parsed = SandboxTokenRefreshResponseSchema.safeParse(await res.json());
      if (parsed.success) {
        sandboxToken = parsed.data.token;
        return "ok";
      }
      return "unavailable";
    } catch {
      // Transient refresh failure (control plane restarting); retried shortly.
      return "unavailable";
    }
  };

  // Self-rescheduling refresh: a failure while the API is unreachable is retried
  // every `tokenRefreshRetryMs` so the 1h token cannot silently expire.
  let sandboxRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSandboxRefresh = (delayMs: number): void => {
    if (shuttingDown) return;
    sandboxRefreshTimer = setTimeout(() => {
      sandboxRefreshTimer = null;
      void refreshSandboxTokenOnce().then((result) => {
        scheduleSandboxRefresh(result === "unavailable" ? tokenRefreshRetryMs : tokenRefreshIntervalMs);
      });
    }, delayMs);
    sandboxRefreshTimer.unref?.();
  };
  scheduleSandboxRefresh(tokenRefreshIntervalMs);

  /** Mints a fresh run token through the sandbox-scoped refresh route. */
  const requestRunToken = async (runId: string): Promise<RunTokenRefreshResult> => {
    const refreshUrl = buildRunUrlTemplate(bootstrap.runTokenRefreshUrlTemplate, runId);
    const call = (): Promise<Response> =>
      fetchImpl(refreshUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${sandboxToken}` },
        signal: AbortSignal.timeout(10_000),
      });
    try {
      let res = await call();
      if (res.status === 401) {
        // The sandbox token itself may have expired during an outage.
        if ((await refreshSandboxTokenOnce()) !== "ok") return { kind: "unavailable" };
        res = await call();
      }
      if (res.ok) {
        const parsed = SandboxTokenRefreshResponseSchema.safeParse(await res.json());
        return parsed.success ? { kind: "refreshed", token: parsed.data.token } : { kind: "unavailable" };
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { kind: "rejected" };
      }
      return { kind: "unavailable" };
    } catch {
      return { kind: "unavailable" };
    }
  };

  const completionInlineWaitMs = deps.completion?.inlineWaitMs ?? COMPLETION_INLINE_WAIT_MS;
  const completionOutbox = new CompletionOutbox({
    stateDir: path.join(
      deps.stateDir ?? (envInput.SDLC_STATE_DIR?.trim() || path.join(os.tmpdir(), "sdlc-worker-state")),
      encodeURIComponent(sandboxId),
      "completions",
    ),
    fetchImpl,
    refreshRunToken: requestRunToken,
    maxWindowMs: deps.completion?.maxWindowMs,
    baseDelayMs: deps.completion?.baseDelayMs,
    maxDelayMs: deps.completion?.maxDelayMs,
    log: (message) => systemLog(message, "stderr"),
    onSettled: (runId) => {
      completedRunIds.add(runId);
      if (activeRuns.size === 0 && !shuttingDown) {
        armIdleTimer();
      }
    },
  });

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = (): void => {
    clearIdleTimer();
    // An undelivered completion keeps the sandbox alive: idling out now would lose the result.
    if (shuttingDown || activeRuns.size > 0 || completionOutbox.size > 0) return;
    idleTimer = setTimeout(() => {
      void initiateShutdown("Idle timeout expired", true);
    }, bootstrap.idleTimeoutSec * 1000);
    idleTimer.unref?.();
  };

  const withWorkspaceLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceMutex;
    let release!: () => void;
    workspaceMutex = new Promise<void>((r) => {
      release = r;
    });
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const acquireWorktree = async (input: {
    kind: "PLANNING" | "AGENT_REVIEW";
    targetSha?: string | null;
    branchName?: string | null;
    defaultBranch: string;
    gitProxyUrl: string;
    runToken: string;
    signal: AbortSignal;
  }): Promise<{ path: string; release: () => Promise<void> }> => {
    const keyTag = input.kind === "PLANNING" ? "plan" : "review";
    const refPart = (input.targetSha || input.branchName || input.defaultBranch).replace(/[^A-Za-z0-9_-]/g, "_");
    const leaseKey = `${keyTag}:${refPart}`;
    let lease = worktreeLeases.get(leaseKey);

    if (!lease) {
      const wtPath = path.join(os.tmpdir(), `sdlc-${keyTag}-${sandboxId.slice(0, 8)}-${refPart.slice(0, 16)}`);
      lease = { key: leaseKey, path: wtPath, refs: 0 };
      worktreeLeases.set(leaseKey, lease);
      lease.creating = doEnsureWorktree({
        repoDir,
        worktreePath: wtPath,
        targetSha: input.targetSha,
        branchName: input.branchName,
        defaultBranch: input.defaultBranch,
        gitProxyUrl: input.gitProxyUrl,
        runToken: input.runToken,
        signal: input.signal,
      })
        .then(() => wtPath)
        .finally(() => {
          if (lease) lease.creating = undefined;
        });
    }

    lease.refs += 1;
    try {
      if (lease.creating) {
        await lease.creating;
      }
    } catch (err) {
      lease.refs -= 1;
      if (lease.refs <= 0) {
        worktreeLeases.delete(leaseKey);
        await doRemoveWorktree(repoDir, lease.path).catch(() => undefined);
      }
      throw err;
    }

    let released = false;
    return {
      path: lease.path,
      release: async () => {
        if (released) return;
        released = true;
        const current = worktreeLeases.get(leaseKey);
        if (!current) return;
        current.refs -= 1;
        if (current.refs <= 0) {
          worktreeLeases.delete(leaseKey);
          await doRemoveWorktree(repoDir, current.path).catch(() => undefined);
        }
      },
    };
  };

  const executeDispatchedRun = (cmd: Extract<SandboxCommand, { type: "START_RUN" }>): void => {
    clearIdleTimer();
    const startedAt = Date.now();
    let currentRunToken = cmd.runToken;
    const controller = new AbortController();
    const control = new RunControlMonitor({
      runId: cmd.runId,
      runToken: currentRunToken,
      outerController: controller,
      activePollMs: 10_000,
    });

    const entry: ActiveRunEntry = {
      runId: cmd.runId,
      runKind: "DEVELOPER",
      stageKind: "DEVELOPMENT",
      controller,
      control,
      batcher: null,
      refreshTimer: null,
      watchdogTimer: null,
      watchdogReason: null,
      evicted: false,
      donePromise: Promise.resolve(),
    };

    const runPromise = (async (): Promise<void> => {
      let spec: RunSpec;
      try {
        spec = await fetchRunSpec(cmd.runSpecUrl, currentRunToken);
      } catch (err) {
        systemLog(
          `Failed to fetch RunSpec for ${cmd.runId}: ${err instanceof Error ? err.message : String(err)}`,
          "stderr",
        );
        activeRuns.delete(cmd.runId);
        completedRunIds.add(cmd.runId);
        if (activeRuns.size === 0 && !shuttingDown) {
          armIdleTimer();
        }
        return;
      }

      if (controller.signal.aborted || control.isCancelled()) {
        activeRuns.delete(cmd.runId);
        completedRunIds.add(cmd.runId);
        if (activeRuns.size === 0 && !shuttingDown) {
          armIdleTimer();
        }
        return;
      }

      const batcher = new LogBatcher({
        runId: spec.runId,
        logUrl: spec.logUrl,
        runToken: currentRunToken,
        secrets: Object.values(spec.resolvedSecrets),
        fetchImpl,
      });
      const chatBatcher = spec.chatUrl
        ? new ChatBatcher({
            runId: spec.runId,
            chatUrl: spec.chatUrl,
            runToken: currentRunToken,
            secrets: Object.values(spec.resolvedSecrets),
            fetchImpl,
          })
        : null;
      const runControl = new RunControlMonitor({
        runId: spec.runId,
        controlUrl: spec.controlUrl,
        stateUrl: spec.stateUrl,
        runToken: currentRunToken,
        outerController: controller,
        log: batcher.log,
        activePollMs: 10_000,
      });
      // Replay any control commands received while fetchRunSpec was in flight.
      for (const pendingCmd of earlyCommands.get(spec.runId) ?? []) {
        runControl.pushCommand(pendingCmd);
      }
      earlyCommands.delete(spec.runId);

      entry.runKind = spec.runKind;
      entry.stageKind = spec.stageKind;
      entry.control = runControl;
      entry.batcher = batcher;

      const mcpStage =
        spec.runKind === "TEST_WRITER"
          ? ("TEST_WRITER" as const)
          : spec.stageKind === "PLANNING" || spec.stageKind === "DEVELOPMENT" || spec.stageKind === "AGENT_REVIEW"
            ? spec.stageKind
            : null;
      const allowedMcp = new Set(mcpStage ? resolveStageMcpServers(spec, mcpStage).map((s) => s.id) : []);
      localProxy.registerRun({
        runId: spec.runId,
        stageKind: spec.stageKind,
        runToken: currentRunToken,
        allowedMcpServers: allowedMcp,
        usesLlm: mcpStage !== null && spec.runKind !== "PREVIEW" && spec.runKind !== "STANDALONE_E2E",
      });
      // Every OpenCode session this run opens is bound to it, so the local proxy can
      // send that session's LLM/MCP traffic upstream with this run's token even when
      // other runs are active in the sandbox.
      const runHarness: AgentHarness = {
        run: (options) =>
          harness.run({
            ...options,
            onSessionId: (sessionId) => {
              localProxy.bindSession(spec.runId, sessionId);
              options.onSessionId?.(sessionId);
            },
          }),
      };

      let runRefreshStopped = false;
      const stopRunRefresh = (): void => {
        runRefreshStopped = true;
        if (entry.refreshTimer) {
          clearTimeout(entry.refreshTimer);
          entry.refreshTimer = null;
        }
      };
      const scheduleRunRefresh = (delayMs: number): void => {
        if (runRefreshStopped) return;
        const timer = setTimeout(() => {
          void requestRunToken(spec.runId).then((result) => {
            if (runRefreshStopped) return;
            if (result.kind === "refreshed") {
              currentRunToken = result.token;
              localProxy.updateRunToken(spec.runId, currentRunToken);
              batcher.updateRunToken(currentRunToken);
              chatBatcher?.updateRunToken(currentRunToken);
              runControl.updateRunToken(currentRunToken);
            }
            scheduleRunRefresh(result.kind === "unavailable" ? tokenRefreshRetryMs : tokenRefreshIntervalMs);
          });
        }, delayMs);
        timer.unref?.();
        entry.refreshTimer = timer;
      };
      scheduleRunRefresh(tokenRefreshIntervalMs);

      const buildCompletionPayload = (final: StageOutcome): WorkerCompletePayload => {
        const usageFromMonitor = runControl.getTotalUsage();
        const hasMonitorUsage =
          usageFromMonitor.inputTokens > 0 ||
          usageFromMonitor.outputTokens > 0 ||
          usageFromMonitor.reasoningTokens > 0 ||
          usageFromMonitor.cacheReadTokens > 0 ||
          usageFromMonitor.cacheWriteTokens > 0 ||
          usageFromMonitor.costUsd !== null;

        return {
          runId: spec.runId,
          status: final.status,
          exitCode: final.exitCode,
          error: final.error ? batcher.redact(final.error) : null,
          opencodeSessionId: final.opencodeSessionId ?? runControl.getSessionId() ?? null,
          durationMs: Math.max(0, Date.now() - startedAt),
          planner: final.planner ?? null,
          review: final.review ?? null,
          testSummary: final.testSummary ?? null,
          commandResults: final.commandResults ?? [],
          commitSha: final.commitSha ?? null,
          changedFiles: final.changedFiles ?? [],
          artifacts: final.artifacts ?? [],
          usage: final.usage ?? (hasMonitorUsage ? usageFromMonitor : null),
        };
      };

      // ---- Per-run watchdog -------------------------------------------------
      // A run that never settles would otherwise sit in `activeRuns` forever and
      // make the daemon report itself active (and never idle out).
      const watchdogBudgetMs = Math.max(1, (deps.watchdog?.computeMs ?? computeRunWatchdogMs)(spec));
      const watchdogGraceMs = deps.watchdog?.graceMs ?? WATCHDOG_GRACE_MS;
      const clearWatchdog = (): void => {
        if (entry.watchdogTimer) {
          clearTimeout(entry.watchdogTimer);
          entry.watchdogTimer = null;
        }
      };
      const armWatchdog = (delayMs: number, fn: () => void): void => {
        clearWatchdog();
        const timer = setTimeout(fn, Math.max(1, delayMs));
        timer.unref?.();
        entry.watchdogTimer = timer;
      };
      const evictStuckRun = (): void => {
        entry.watchdogTimer = null;
        if (activeRuns.get(spec.runId) !== entry) return;
        entry.evicted = true;
        const reason = `${entry.watchdogReason ?? "Run exceeded its watchdog limit"} and did not stop within ${Math.round(watchdogGraceMs / 1000)}s of being aborted`;
        systemLog(`Evicting stuck run ${spec.runId}: ${reason}`, "stderr");
        stopRunRefresh();
        runControl.stop();
        localProxy.unregisterRun(spec.runId);
        batcher.push(`ERROR: ${reason}`, "stderr");
        void chatBatcher?.close({ drainTimeoutMs: 0 });
        void batcher.close({ drainTimeoutMs: 0 });
        void completionOutbox.enqueue({
          runId: spec.runId,
          completeUrl: spec.completeUrl,
          payload: buildCompletionPayload({ status: "TIMED_OUT", exitCode: 1, error: reason }),
          runToken: currentRunToken,
        });
        activeRuns.delete(spec.runId);
        completedRunIds.add(spec.runId);
        if (activeRuns.size === 0 && !shuttingDown) {
          armIdleTimer();
        }
      };
      const onWatchdog = (): void => {
        entry.watchdogTimer = null;
        if (activeRuns.get(spec.runId) !== entry) return;
        if (runControl.isPauseRequested()) {
          // Operator pauses do not consume the budget (they have their own idle limit).
          armWatchdog(Math.min(30_000, watchdogBudgetMs), onWatchdog);
          return;
        }
        const activeMs = Date.now() - startedAt - runControl.getTotalPausedMs();
        if (activeMs < watchdogBudgetMs) {
          armWatchdog(watchdogBudgetMs - activeMs, onWatchdog);
          return;
        }
        const minutes = Math.round(watchdogBudgetMs / MINUTE_MS);
        const reason = `Run exceeded its ${minutes >= 1 ? `${minutes} minute` : `${watchdogBudgetMs}ms`} watchdog limit`;
        entry.watchdogReason = reason;
        batcher.push(`[watchdog] ${reason}; aborting run`, "stderr");
        runControl.pushCommand({ kind: "CANCEL", message: reason });
        if (!controller.signal.aborted) {
          controller.abort(new Error(reason));
        }
        armWatchdog(watchdogGraceMs, evictStuckRun);
      };
      armWatchdog(watchdogBudgetMs - (Date.now() - startedAt), onWatchdog);

      let outcome: StageOutcome = {
        status: "FAILED",
        exitCode: 1,
        error: "Worker run terminated unexpectedly",
      };

      try {
        batcher.push(
          `Starting run ${spec.runId} (stage=${spec.stageId}:${spec.stageKind}, kind=${spec.runKind}, attempt=${spec.attempt}, warm=true)`,
          "system",
        );

        const isReadOnlyStage =
          spec.runKind !== "PREVIEW" && (spec.stageKind === "PLANNING" || spec.stageKind === "AGENT_REVIEW");

        if (isReadOnlyStage) {
          const wt = await acquireWorktree({
            kind: spec.stageKind === "PLANNING" ? "PLANNING" : "AGENT_REVIEW",
            targetSha: spec.stageKind === "AGENT_REVIEW" ? (spec.repo.headSha ?? workspaceHeadSha) : null,
            branchName: spec.stageKind === "AGENT_REVIEW" ? spec.repo.branchName : null,
            defaultBranch: spec.repo.defaultBranch,
            gitProxyUrl: spec.gitProxyUrl,
            runToken: currentRunToken,
            signal: controller.signal,
          });
          try {
            runControl.start();
            outcome = await doExecuteStage({
              spec,
              runToken: currentRunToken,
              repoDir: wt.path,
              harness: runHarness,
              log: batcher.log,
              onChatEvent: chatBatcher?.onChatEvent,
              signal: controller.signal,
              control: runControl,
            });
          } finally {
            await wt.release();
          }
        } else {
          // If a PREVIEW run is holding /workspace and a non-preview run arrives (e.g. Send Back), stop preview first.
          if (spec.runKind !== "PREVIEW") {
            const activePreviews = [...activeRuns.values()].filter((r) => r.runKind === "PREVIEW" && r.runId !== spec.runId);
            for (const prev of activePreviews) {
              prev.batcher?.push("Stopping active preview before workspace stage transition", "system");
              prev.controller.abort(new Error("Superseded by workspace stage"));
            }
            if (activePreviews.length > 0) {
              await Promise.all(activePreviews.map((p) => p.donePromise.catch(() => undefined)));
            }
          }

          outcome = await withWorkspaceLock(async () => {
            if (spec.repo.branchName) {
              const synced = await doSyncBranch({
                gitProxyUrl: spec.gitProxyUrl,
                runToken: currentRunToken,
                defaultBranch: spec.repo.defaultBranch,
                branchName: spec.repo.branchName,
                expectedHeadSha: spec.repo.headSha ?? null,
                cwd: repoDir,
                signal: controller.signal,
              });
              if (synced) workspaceHeadSha = synced;
            }

            if (stageNeedsRuntimeEnv(spec.stageKind)) {
              const setupComponents: Component[] =
                spec.runKind === "PREVIEW"
                  ? resolvePreviewComponents(spec.config)
                  : spec.stageKind === "VERIFY_COMPONENT" && spec.verifyComponentId
                    ? resolveVerifyComponents(spec.config, spec.verifyComponentId)
                    : resolveComponentsWithDeps(spec.config, spec.componentIds);

              const uncovered = setupComponents.filter((c) => !installedSetupIds.has(c.id));
              if (uncovered.length > 0) {
                await doRunSetup(spec, repoDir, uncovered, batcher.log, controller.signal, {
                  skipGlobalSetup: installedSetupIds.size > 0,
                });
                for (const comp of uncovered) {
                  installedSetupIds.add(comp.id);
                }
              } else if (setupComponents.length > 0) {
                batcher.push("Setup skipped (warm task sandbox already prepared)", "system");
              }
            }

            runControl.start();
            const stageRes = await doExecuteStage({
              spec,
              runToken: currentRunToken,
              repoDir,
              harness: runHarness,
              log: batcher.log,
              onChatEvent: chatBatcher?.onChatEvent,
              signal: controller.signal,
              control: runControl,
            });

            if (
              (spec.stageKind === "DEVELOPMENT" || spec.runKind === "TEST_WRITER") &&
              stageRes.commitSha &&
              /^[0-9a-f]{40}$/i.test(stageRes.commitSha)
            ) {
              workspaceHeadSha = stageRes.commitSha;
              handoffDirty = true;
            }

            return stageRes;
          });
        }

        if ((controller.signal.aborted || runControl.isCancelled()) && outcome.status !== "COMPLETED") {
          outcome = {
            ...outcome,
            status: "CANCELLED",
            error:
              runControl.getCancelReason() ??
              (controller.signal.reason instanceof Error
                ? controller.signal.reason.message
                : outcome.error ?? "Run cancelled"),
          };
        }

        batcher.push(
          `Run finished with status=${outcome.status} (exitCode=${outcome.exitCode ?? "null"})`,
          "system",
        );
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const cleanMsg = batcher.redact(rawMsg);
        if (controller.signal.aborted || runControl.isCancelled()) {
          outcome = {
            status: "CANCELLED",
            exitCode: 1,
            error: cleanMsg || "Run cancelled",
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
        clearWatchdog();
        if (entry.evicted) {
          // The watchdog already reported this run and released its slot; a late
          // unwind must not report a second, different result.
          await cleanupSdlcOpenCodeFiles(repoDir).catch(() => undefined);
        } else {
          if (entry.watchdogReason && outcome.status !== "COMPLETED") {
            outcome = { ...outcome, status: "TIMED_OUT", exitCode: outcome.exitCode ?? 1, error: entry.watchdogReason };
          }
          stopRunRefresh();
          runControl.stop();
          localProxy.unregisterRun(spec.runId);
          await cleanupSdlcOpenCodeFiles(repoDir).catch(() => undefined);
          // Drained concurrently and bounded, so an unreachable control plane cannot
          // delay persisting the completion by more than one drain window.
          await Promise.all([chatBatcher?.close(), batcher.close()]);

          // Durable delivery: held in memory + on disk and retried with backoff until
          // the control plane acknowledges it. Wait briefly so the normal case stays
          // ordered; during an API outage the run slot is released and delivery
          // continues in the background (the sandbox stays alive meanwhile).
          const delivery = completionOutbox.enqueue({
            runId: spec.runId,
            completeUrl: spec.completeUrl,
            payload: buildCompletionPayload(outcome),
            runToken: currentRunToken,
          });
          let inlineTimer: ReturnType<typeof setTimeout> | null = null;
          const delivered = await Promise.race([
            delivery,
            new Promise<"pending">((resolve) => {
              inlineTimer = setTimeout(() => resolve("pending"), completionInlineWaitMs);
            }),
          ]);
          if (inlineTimer) clearTimeout(inlineTimer);
          if (delivered === "pending") {
            systemLog(
              `Completion for ${spec.runId} is still undelivered; retrying in the background`,
              "stderr",
            );
          }

          if (activeRuns.get(spec.runId) === entry) {
            activeRuns.delete(spec.runId);
          }
          if (!completionOutbox.has(spec.runId)) {
            completedRunIds.add(spec.runId);
          }
          if (activeRuns.size === 0 && !shuttingDown) {
            armIdleTimer();
          }
        }
      }
    })();

    entry.donePromise = runPromise;
    activeRuns.set(cmd.runId, entry);
  };

  let shutdownPromise: Promise<void> | null = null;
  const initiateShutdown = async (reason: string, saveHandoff: boolean): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    clearIdleTimer();
    if (sandboxRefreshTimer) clearTimeout(sandboxRefreshTimer);
    systemLog(`Shutting down (${reason}, saveHandoff=${saveHandoff})`, "system");

    shutdownPromise = (async () => {
      bootController.abort(new Error(reason));
      for (const active of activeRuns.values()) {
        active.control.pushCommand({ kind: "CANCEL", message: reason });
        if (!active.controller.signal.aborted) {
          active.controller.abort(new Error(reason));
        }
      }
      if (activeRuns.size > 0) {
        await Promise.allSettled([...activeRuns.values()].map((r) => r.donePromise));
      }

      if (saveHandoff && handoffDirty && workspaceHeadSha && /^[0-9a-f]{40}$/i.test(workspaceHeadSha)) {
        if (savedHandoffSha?.toLowerCase() !== workspaceHeadSha.toLowerCase()) {
          await doSaveHandoff({
            cacheDir,
            repoDir,
            taskId: bootstrap.taskId,
            commitSha: workspaceHeadSha,
            runtimeImage: bootstrap.config.runtime.image,
            setupComponentIds: [...installedSetupIds],
            log: systemLog,
          }).catch(() => undefined);
          savedHandoffSha = workspaceHeadSha.toLowerCase();
          handoffDirty = false;
        }
      }

      for (const wt of [...worktreeLeases.values()]) {
        await doRemoveWorktree(repoDir, wt.path).catch(() => undefined);
      }
      worktreeLeases.clear();

      // Last chance for undelivered completions: retry immediately, wait a bounded
      // time, then leave whatever is still pending on disk for a restarted daemon.
      if (completionOutbox.size > 0) {
        completionOutbox.kick();
        const drained = await completionOutbox.drain(deps.completion?.shutdownDrainMs ?? COMPLETION_SHUTDOWN_DRAIN_MS);
        if (!drained) {
          systemLog(
            `Shutting down with undelivered completions kept on disk: ${completionOutbox.pendingRunIds().join(", ")}`,
            "stderr",
          );
        }
      }
      await completionOutbox.stop();

      await openCodeManager?.stop().catch(() => undefined);
      await localProxy.stop().catch(() => undefined);
      exitResolver?.(0);
    })();

    return shutdownPromise;
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    void initiateShutdown(`Received ${sig}`, true);
  };
  const onDepAbort = (): void => {
    void initiateShutdown("Aborted by caller signal", false);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  if (deps.signal) {
    if (deps.signal.aborted) {
      onDepAbort();
    } else {
      deps.signal.addEventListener("abort", onDepAbort, { once: true });
    }
  }

  // Resend completions a previous daemon process could not deliver before it exited.
  const restoredCompletions = completionOutbox.restore();
  if (restoredCompletions.length > 0) {
    systemLog(`Resending ${restoredCompletions.length} completion(s) left by a previous daemon: ${restoredCompletions.join(", ")}`, "system");
  }

  // Discover skills/commands and send ready notification to API
  const availableSkills: AgentSkillDto[] = openCodeManager
    ? await openCodeManager.listSkillsAndCommands(repoDir).catch(() => discoverRepoSkills(repoDir))
    : discoverRepoSkills(repoDir);

  const readyPayload = SandboxReadyPayloadSchema.parse({
    sandboxId,
    workspaceHeadSha,
    setupComponentIds: [...installedSetupIds],
    availableSkills,
  });
  await fetchImpl(bootstrap.readyUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sandboxToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(readyPayload),
    signal: AbortSignal.timeout(10_000),
  }).catch((err) => {
    systemLog(`POST ready failed: ${err instanceof Error ? err.message : String(err)}`, "stderr");
  });

  const heartbeatTimer = setInterval(() => {
    if (shuttingDown) return;
    const hb = SandboxHeartbeatPayloadSchema.parse({
      sandboxId,
      // Runs whose completion is still undelivered are reported as active so the
      // control plane does not idle-stop the sandbox before the result lands.
      activeRunIds: [...new Set([...activeRuns.keys(), ...completionOutbox.pendingRunIds()])],
      workspaceHeadSha,
      setupComponentIds: [...installedSetupIds],
    });
    void fetchImpl(bootstrap.heartbeatUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sandboxToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(hb),
      signal: AbortSignal.timeout(8_000),
    }).catch(() => undefined);
  }, deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  armIdleTimer();

  const handleCommand = (rawJson: string): void => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      return;
    }
    const parsed = SandboxCommandSchema.safeParse(parsedJson);
    if (!parsed.success) return;
    const cmd = parsed.data;

    switch (cmd.type) {
      case "START_RUN": {
        if (
          shuttingDown ||
          activeRuns.has(cmd.runId) ||
          completedRunIds.has(cmd.runId) ||
          completionOutbox.has(cmd.runId)
        ) {
          return;
        }
        void executeDispatchedRun(cmd);
        break;
      }
      case "RUN_CONTROL": {
        const active = activeRuns.get(cmd.runId);
        if (!active) return;
        const ctrlPayload = {
          id: cmd.commandId,
          kind: cmd.kind,
          message: cmd.message,
          delivery: cmd.delivery,
          skillName: cmd.skillName,
          skillKind: cmd.skillKind,
        };
        if (active.batcher === null) {
          const list = earlyCommands.get(cmd.runId) ?? [];
          list.push(ctrlPayload);
          earlyCommands.set(cmd.runId, list);
        }
        active.control.pushCommand(ctrlPayload);
        if (cmd.kind === "CANCEL" && !active.controller.signal.aborted) {
          active.controller.abort(new Error(cmd.message ?? "Cancelled by operator"));
        }
        break;
      }
      case "SHUTDOWN": {
        void initiateShutdown(cmd.reason, cmd.saveHandoff);
        break;
      }
    }
  };

  // Persistent outbound SSE command stream loop
  const streamLoop = (async (): Promise<void> => {
    let attempt = 0;
    while (!shuttingDown && !bootController.signal.aborted) {
      try {
        const res = await fetchImpl(bootstrap.streamUrl, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${sandboxToken}`,
            Accept: "text/event-stream",
          },
          signal: bootController.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Sandbox stream failed (${res.status})`);
        }
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!shuttingDown && !bootController.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (!line || line.startsWith(":")) continue;
              if (line.startsWith("data:")) {
                dataLines.push(line.slice("data:".length).trimStart());
              }
            }
            if (dataLines.length > 0) {
              handleCommand(dataLines.join("\n").trim());
            }
          }
        }
      } catch {
        if (shuttingDown || bootController.signal.aborted) break;
      }

      if (shuttingDown || bootController.signal.aborted) break;
      attempt += 1;
      await sleep(Math.min(5000, 200 * 2 ** Math.min(attempt, 4)), bootController.signal);
    }
  })();

  const exitCode = await daemonDonePromise;
  clearInterval(heartbeatTimer);
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  deps.signal?.removeEventListener("abort", onDepAbort);
  await streamLoop.catch(() => undefined);
  return exitCode;
}

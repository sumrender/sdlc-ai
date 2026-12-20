import { createHash, randomUUID } from "node:crypto";
import { and, count, eq, inArray } from "drizzle-orm";
import {
  PREVIEW_BRIDGE_PORT,
  RunKindSchema,
  SandboxBootstrapSpecSchema,
  StageKindSchema,
  extractSecretRefs,
  type ProjectConfigV3,
  type RepoSnapshotEntry,
  type RunSpec,
  type SandboxBootstrapSpec,
  type SandboxCommand,
  type SandboxHeartbeatPayload,
  type SandboxReadyPayload,
} from "@sdlc-ai/shared";
import {
  agentRuns,
  organizations,
  taskPreviews,
  taskSandboxes,
  tasks,
  testRuns,
  type ProjectRow,
  type TaskRow,
  type TaskSandboxRow,
} from "../db/schema.js";
import { toRepoSnapshot } from "../db/repos.js";
import type { DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { SandboxError, errorMessage } from "../errors.js";
import type { EventBus } from "../events/bus.js";
import type { ProjectRegistry, ProjectRuntime } from "../integrations/project-registry.js";
import { acquireTaskLock, isUuid, parseRepoSnapshot, parseSnapshotConfig } from "../pipeline/tasks.js";
import type { ExecutionPlane, ExecutionStatus } from "../ports.js";
import { mintRunTokenForStage, signSandboxToken, type RunTokenSecret } from "./run-tokens.js";

const SANDBOX_ACTIVE_STATUSES = ["STARTING", "ACTIVE", "IDLE"] as const;
const DEFAULT_SANDBOX_TOKEN_TTL_SEC = 3600;
const DEFAULT_GRACEFUL_STOP_WAIT_MS = 5_000;
const GRACEFUL_STOP_POLL_MS = 200;
/** Hard cap on how long one sandbox container may live, however busy it is. */
const DEFAULT_SANDBOX_MAX_LIFETIME_SEC = 24 * 60 * 60;
/** Upper bound on commands buffered for one sandbox whose stream is not attached. */
const DEFAULT_MAX_PENDING_COMMANDS = 200;
const DEFAULT_INSPECT_ATTEMPTS = 3;
const DEFAULT_INSPECT_RETRY_DELAY_MS = 250;

/**
 * Outcome of inspecting a sandbox execution. `ok: false` means the backend call itself failed
 * (throttling, network): the execution state is unknown and must never be read as "gone".
 */
type SandboxInspectResult = { ok: true; status: ExecutionStatus } | { ok: false; error: unknown };

export const FORBIDDEN_WORKER_SECRET_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "RENDER_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CF_API_TOKEN",
  "OPENCODE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "AGNES_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "COHERE_API_KEY",
  "AZURE_OPENAI_API_KEY",
]);

export function extractProviderSecretNames(config: ProjectConfigV3): Set<string> {
  const out = new Set<string>();
  for (const provider of Object.values(config.agent.providers)) {
    if (!provider.apiKeySecret) continue;
    const trimmed = provider.apiKeySecret.trim();
    const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
    out.add(match?.[1] ?? trimmed);
  }
  for (const mcpServer of config.agent.mcpServers) {
    if (mcpServer.type !== "remote") continue;
    if (mcpServer.apiKeySecret) {
      const trimmed = mcpServer.apiKeySecret.trim();
      const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
      out.add(match?.[1] ?? trimmed);
    }
    for (const name of extractSecretRefs(mcpServer.headers)) {
      out.add(name);
    }
  }
  for (const target of config.deployTargets) {
    for (const val of Object.values(target.config)) {
      if (!val) continue;
      for (const name of extractSecretRefs(val)) {
        out.add(name);
      }
    }
  }
  return out;
}

/**
 * Extracts only non-forbidden decrypted secrets referenced by `config.runtime.sidecars`
 * so sandbox bootstrap specs never expose app, LLM, GitHub, or deploy credentials.
 */
export function buildSandboxSidecarSecrets(
  config: ProjectConfigV3,
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>(extractSecretRefs(config.runtime.sidecars));
  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

/**
 * Syncs live project agent models and provider overrides into a sandbox config snapshot
 * so changing project models/providers after task creation updates opencode serve config.
 */
export function mergeLiveAgentBootstrapConfig(
  baseConfig: ProjectConfigV3,
  runtime: Pick<ProjectRuntime, "models" | "config">,
): ProjectConfigV3 {
  return {
    ...baseConfig,
    agent: {
      ...baseConfig.agent,
      models: {
        developer: runtime.models.developer,
        fast: runtime.models.fast,
      },
      providers: {
        ...baseConfig.agent.providers,
        ...runtime.config.agent.providers,
      },
    },
  };
}

export function computeSandboxConfigHash(
  config: ProjectConfigV3,
  project: Pick<ProjectRow, "owner" | "repo" | "defaultBranch">,
  sidecarSecrets: Record<string, string>,
  repoSnapshot?: readonly RepoSnapshotEntry[],
): string {
  const sortedSecrets = Object.keys(sidecarSecrets)
    .sort()
    .map((k) => [k, sidecarSecrets[k]]);
  const sortedProviders = Object.entries(config.agent.providers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, v.baseUrl ?? null, v.apiKeySecret ?? null]);
  const payload = JSON.stringify({
    owner: project.owner,
    repo: project.repo,
    defaultBranch: project.defaultBranch,
    image: config.runtime.image,
    resources: config.runtime.resources,
    sidecars: config.runtime.sidecars,
    sidecarSecrets: sortedSecrets,
    previewEnabled: Boolean(config.preview?.enabled),
    agentModels: config.agent.models,
    agentProviders: sortedProviders,
    // Only a multi-repo set changes the hash: a single repo is already covered by owner/repo/defaultBranch
    // above, and leaving it out keeps the hash (and so warm sandbox reuse) unchanged for single-repo projects.
    ...(repoSnapshot && repoSnapshot.length > 1
      ? { repos: repoSnapshot.map((r) => [r.key, r.owner, r.repo, r.defaultBranch]) }
      : {}),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export interface SandboxStreamSink {
  send: (command: SandboxCommand) => Promise<void>;
  close: () => void;
}

export interface TaskSandboxManagerDeps {
  dbScope: DbScope;
  executionPlane: ExecutionPlane;
  bus: EventBus;
  registry: ProjectRegistry;
  runTokenSecret: RunTokenSecret;
  workerControlPlaneUrl: string;
  getRunSpec: (runId: string) => Promise<RunSpec | null>;
  onSandboxDied?: (sandboxId: string, reason: string) => Promise<void>;
}

export interface TaskSandboxManagerOptions {
  enabled?: boolean;
  mode?: "persistent" | "oneshot";
  idleTimeoutSec?: number;
  reconcileGraceMs?: number;
  gracefulStopWaitMs?: number;
  tokenTtlSec?: number;
  /** Hard maximum lifetime of one sandbox container; it is stopped with handoff once exceeded. */
  maxLifetimeSec?: number;
  /** Maximum commands buffered per sandbox while its stream is detached (oldest are dropped). */
  maxPendingCommands?: number;
  /** How often `ensureSandbox` retries a failing `inspect` before assuming the sandbox is still alive. */
  inspectAttempts?: number;
  inspectRetryDelayMs?: number;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Manages the lifecycle of long-lived 1-container-per-task sandboxes (`task_sandboxes`):
 * serialized provisioning, config-drift replacement, outbound SSE command dispatch,
 * stage-scoped run token refresh, idle-timeout reaping, and crash reconciliation.
 */
export class TaskSandboxManager {
  private readonly deps: TaskSandboxManagerDeps;
  private readonly mode: "persistent" | "oneshot";
  private readonly enabled: boolean;
  private readonly idleTimeoutSec: number;
  private readonly reconcileGraceMs: number;
  private readonly gracefulStopWaitMs: number;
  private readonly tokenTtlSec: number;
  private readonly maxLifetimeMs: number;
  private readonly maxPendingCommands: number;
  private readonly inspectAttempts: number;
  private readonly inspectRetryDelayMs: number;

  private readonly ensureChains = new Map<string, Promise<TaskSandboxRow>>();
  private readonly stopChains = new Map<string, Promise<void>>();
  private readonly missingSince = new Map<string, number>();
  private readonly activeStreams = new Map<string, SandboxStreamSink>();
  private readonly pendingCommands = new Map<string, SandboxCommand[]>();
  /**
   * Run ids this process has handed a START_RUN for, per sandbox. Empty after an API restart, which is
   * how `redispatchUndeliveredRuns` recognises runs whose START_RUN was lost with the old process.
   */
  private readonly dispatchedRuns = new Map<string, Set<string>>();

  constructor(deps: TaskSandboxManagerDeps, options: TaskSandboxManagerOptions = {}) {
    this.deps = deps;
    this.mode = options.mode ?? env.TASK_SANDBOX_MODE;
    this.enabled = options.enabled ?? (this.mode === "persistent" && deps.executionPlane.kind !== "fake");
    this.idleTimeoutSec = options.idleTimeoutSec ?? env.TASK_SANDBOX_IDLE_TIMEOUT_SEC;
    this.reconcileGraceMs = options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000;
    this.gracefulStopWaitMs = options.gracefulStopWaitMs ?? DEFAULT_GRACEFUL_STOP_WAIT_MS;
    this.tokenTtlSec = options.tokenTtlSec ?? DEFAULT_SANDBOX_TOKEN_TTL_SEC;
    this.maxLifetimeMs = Math.max(1, options.maxLifetimeSec ?? DEFAULT_SANDBOX_MAX_LIFETIME_SEC) * 1000;
    this.maxPendingCommands = Math.max(1, options.maxPendingCommands ?? DEFAULT_MAX_PENDING_COMMANDS);
    this.inspectAttempts = Math.max(1, options.inspectAttempts ?? DEFAULT_INSPECT_ATTEMPTS);
    this.inspectRetryDelayMs = Math.max(0, options.inspectRetryDelayMs ?? DEFAULT_INSPECT_RETRY_DELAY_MS);
  }

  /**
   * Inspects an execution without collapsing a failed call into "missing": a thrown `inspect`
   * (e.g. throttled DescribeTasks) is reported as `ok: false` so callers can skip instead of stopping.
   */
  private async inspectExecution(executionRef: string, attempts = 1): Promise<SandboxInspectResult> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0 && this.inspectRetryDelayMs > 0) await delayMs(this.inspectRetryDelayMs);
      try {
        return { ok: true, status: await this.deps.executionPlane.inspect(executionRef) };
      } catch (err) {
        lastError = err;
      }
    }
    return { ok: false, error: lastError };
  }

  private forgetSandboxState(sandboxId: string): void {
    this.pendingCommands.delete(sandboxId);
    this.dispatchedRuns.delete(sandboxId);
    this.missingSince.delete(sandboxId);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private withEnsureChain(taskId: string, fn: () => Promise<TaskSandboxRow>): Promise<TaskSandboxRow> {
    // Chain after the previous ensure for this task, whatever its outcome; only ordering matters here.
    const prev: Promise<unknown> = this.ensureChains.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    );
    this.ensureChains.set(taskId, run);
    void cleanup.finally(() => {
      if (this.ensureChains.get(taskId) === run) {
        this.ensureChains.delete(taskId);
      }
    });
    return run;
  }

  async getSandbox(sandboxId: string): Promise<TaskSandboxRow | null> {
    if (!isUuid(sandboxId)) return null;
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select().from(taskSandboxes).where(eq(taskSandboxes.id, sandboxId)).limit(1),
    );
    return row ?? null;
  }

  async getActiveSandboxForTask(orgId: string, taskId: string): Promise<TaskSandboxRow | null> {
    if (!isUuid(taskId)) return null;
    const [row] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(
          and(
            eq(taskSandboxes.orgId, orgId),
            eq(taskSandboxes.taskId, taskId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .limit(1),
    );
    return row ?? null;
  }

  async isSandboxActive(sandboxId: string): Promise<boolean> {
    const row = await this.getSandbox(sandboxId);
    if (!row) return false;
    return SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number]);
  }

  async resolveSandboxMcpContext(
    sandboxId: string,
  ): Promise<{ projectId: string; config: ProjectConfigV3; activeRunSpecs: RunSpec[] } | null> {
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return null;
    }

    const { task, activeAgents, activeTests } = await this.deps.dbScope.forOrg(row.orgId).query(async (tx) => {
      const [foundTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, row.orgId), eq(tasks.id, row.taskId)))
        .limit(1);
      if (!foundTask) {
        return { task: null, activeAgents: [] as Array<{ id: string }>, activeTests: [] as Array<{ id: string }> };
      }
      const [agents, tests] = await Promise.all([
        tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, row.orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
            ),
          ),
        tx
          .select({ id: testRuns.id })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, row.orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
      ]);
      return { task: foundTask, activeAgents: agents, activeTests: tests };
    });
    if (!task) return null;

    const runtime = await this.deps.registry.forProject(row.orgId, task.projectId);
    const config = mergeLiveAgentBootstrapConfig(parseSnapshotConfig(task.configSnapshot) ?? runtime.config, runtime);

    const runIds = [...activeAgents.map((r) => r.id), ...activeTests.map((r) => r.id)];
    const resolvedSpecs = await Promise.all(runIds.map((id) => this.deps.getRunSpec(id).catch(() => null)));
    const activeRunSpecs = resolvedSpecs.filter((s): s is RunSpec => s !== null);

    return {
      projectId: row.projectId,
      config,
      activeRunSpecs,
    };
  }

  async getBootstrapSpec(sandboxId: string): Promise<SandboxBootstrapSpec | null> {
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return null;
    }

    const [task] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, row.orgId), eq(tasks.id, row.taskId)))
        .limit(1),
    );
    if (!task) return null;

    const runtime = await this.deps.registry.forProject(row.orgId, task.projectId);
    const config = mergeLiveAgentBootstrapConfig(parseSnapshotConfig(task.configSnapshot) ?? runtime.config, runtime);
    const sidecarSecrets = buildSandboxSidecarSecrets(config, runtime.secrets);
    const base = this.deps.workerControlPlaneUrl.replace(/\/+$/, "");
    const owner = runtime.primaryRepo.owner;
    const repo = runtime.primaryRepo.repo;

    return SandboxBootstrapSpecSchema.parse({
      sandboxId: row.id,
      taskId: row.taskId,
      projectId: row.projectId,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.primaryRepo.defaultBranch,
        ...(task.branchName ? { branchName: task.branchName } : {}),
        ...(row.workspaceHeadSha ? { headSha: row.workspaceHeadSha } : {}),
      },
      config,
      sidecarSecrets,
      gitProxyUrl: `${base}/internal/proxy/git/${row.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      mcpProxyUrl: `${base}/internal/proxy/mcp`,
      streamUrl: `${base}/internal/sandboxes/${row.id}/stream`,
      readyUrl: `${base}/internal/sandboxes/${row.id}/ready`,
      heartbeatUrl: `${base}/internal/sandboxes/${row.id}/heartbeat`,
      tokenRefreshUrl: `${base}/internal/sandboxes/${row.id}/token/refresh`,
      runTokenRefreshUrlTemplate: `${base}/internal/sandboxes/${row.id}/runs/{runId}/token/refresh`,
      idleTimeoutSec: row.idleTimeoutSec,
    });
  }

  /**
   * Returns a healthy active/idle/starting sandbox for `task`, reusing the existing
   * container if its execution is still RUNNING and configHash matches, or replacing it.
   */
  ensureSandbox(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    headSha?: string | null,
  ): Promise<TaskSandboxRow> {
    const orgId = runtime.project.orgId;
    const eventScope = { orgId, projectId: task.projectId };

    return this.withEnsureChain(task.id, async () => {
      const effectiveConfig = mergeLiveAgentBootstrapConfig(config, runtime);
      const sidecarSecrets = buildSandboxSidecarSecrets(effectiveConfig, runtime.secrets);
      const configHash = computeSandboxConfigHash(
        effectiveConfig,
        runtime.primaryRepo,
        sidecarSecrets,
        parseRepoSnapshot(task.repoSnapshot) ?? toRepoSnapshot(runtime.repos),
      );
      const existing = await this.getActiveSandboxForTask(orgId, task.id);

      if (existing) {
        if (existing.configHash === configHash && existing.executionRef) {
          const inspected = await this.inspectExecution(existing.executionRef, this.inspectAttempts);
          if (!inspected.ok) {
            // Unknown state is not "gone": keep the warm sandbox. If it really died, the reconciler
            // fails it once inspect answers again and the pipeline reconciler settles its runs.
            console.warn(
              `[sandbox-manager] inspect failed for sandbox ${existing.id}; reusing it:`,
              errorMessage(inspected.error),
            );
          }
          if (!inspected.ok || inspected.status.state === "RUNNING") {
            const [touched] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
              tx
                .update(taskSandboxes)
                .set({ lastActivityAt: new Date() })
                .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, existing.id)))
                .returning(),
            );
            return touched ?? existing;
          }
          await this.stopSandboxRow(existing, `Sandbox exited (${inspected.status.state})`, false, true);
        } else {
          const reason = existing.configHash !== configHash ? "Runtime config changed" : "Missing execution ref";
          await this.stopSandboxRow(existing, reason, existing.configHash !== configHash, !existing.executionRef);
        }
      }

      const sandboxId = randomUUID();
      const now = new Date();
      const { inserted, efsAccessPointId, superseded } = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
        await acquireTaskLock(tx, task.id);
        const supersededRows = await tx
          .update(taskSandboxes)
          .set({ status: "STOPPED", stoppedAt: now })
          .where(
            and(
              eq(taskSandboxes.orgId, orgId),
              eq(taskSandboxes.taskId, task.id),
              inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
            ),
          )
          .returning({ id: taskSandboxes.id, executionRef: taskSandboxes.executionRef });

        const [orgRow] = await tx
          .select({ efsAccessPointId: organizations.efsAccessPointId })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1);

        const [row] = await tx
          .insert(taskSandboxes)
          .values({
            id: sandboxId,
            orgId,
            taskId: task.id,
            projectId: task.projectId,
            status: "STARTING",
            configHash,
            workspaceHeadSha: headSha ?? null,
            idleTimeoutSec: this.idleTimeoutSec,
            lastActivityAt: now,
            startedAt: now,
          })
          .returning();
        return {
          inserted: row!,
          efsAccessPointId: orgRow?.efsAccessPointId ?? undefined,
          superseded: supersededRows,
        };
      });

      // A sandbox that became active between the check above and the lock is superseded here:
      // drop its in-memory state and stop its execution so it cannot linger untracked.
      for (const old of superseded) {
        this.forgetSandboxState(old.id);
        const oldStream = this.activeStreams.get(old.id);
        if (oldStream) {
          this.activeStreams.delete(old.id);
          oldStream.close();
        }
        if (old.executionRef) {
          await this.deps.executionPlane.stop(old.executionRef).catch((err) => {
            console.warn(`[sandbox-manager] Failed stopping superseded sandbox ${old.id}:`, errorMessage(err));
          });
        }
      }

      const base = this.deps.workerControlPlaneUrl.replace(/\/+$/, "");
      const sandboxSpecUrl = `${base}/internal/sandboxes/${sandboxId}/spec`;
      const sandboxToken = signSandboxToken(
        { orgId, sandboxId, taskId: task.id, projectId: task.projectId, ttlSec: this.tokenTtlSec },
        this.deps.runTokenSecret,
      );

      try {
        const handle = await this.deps.executionPlane.launch({
          orgId,
          ...(efsAccessPointId ? { efsAccessPointId } : {}),
          runId: sandboxId,
          taskId: task.id,
          projectId: task.projectId,
          projectSlug: runtime.project.slug,
          stageId: "sandbox",
          stageKind: "DEVELOPMENT",
          image: config.runtime.image,
          resources: config.runtime.resources,
          sidecars: config.runtime.sidecars,
          env: config.runtime.env,
          resolvedSecrets: sidecarSecrets,
          runSpecUrl: sandboxSpecUrl,
          runToken: sandboxToken,
          ...(config.preview?.enabled ? { publishPort: PREVIEW_BRIDGE_PORT } : {}),
          sandbox: {
            sandboxId,
            sandboxSpecUrl,
            sandboxToken,
          },
        });

        const [updated] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
          tx
            .update(taskSandboxes)
            .set({ executionRef: handle.executionRef, lastActivityAt: new Date() })
            .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, sandboxId)))
            .returning(),
        );

        await this.deps.bus.emit(
          task.id,
          "SANDBOX_STARTED",
          {
            sandboxId,
            executionRef: handle.executionRef,
            image: config.runtime.image,
            idleTimeoutSec: this.idleTimeoutSec,
          },
          eventScope,
        );

        return updated ?? inserted;
      } catch (err) {
        const msg = errorMessage(err);
        this.forgetSandboxState(sandboxId);
        await this.deps.dbScope.forOrg(orgId).query((tx) =>
          tx
            .update(taskSandboxes)
            .set({ status: "FAILED", stoppedAt: new Date(), error: `Sandbox launch failed: ${msg}` })
            .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, sandboxId))),
        );
        await this.deps.bus.emit(task.id, "SANDBOX_FAILED", { sandboxId, error: msg }, eventScope);
        throw err;
      }
    });
  }

  private async enqueueOrSend(sandboxId: string, command: SandboxCommand): Promise<void> {
    const stream = this.activeStreams.get(sandboxId);
    if (stream) {
      try {
        await stream.send(command);
        return;
      } catch {
        // Fall through to queue so the next SSE reconnect receives the command.
      }
    }
    this.queueCommands(sandboxId, [command]);
  }

  /** Appends to a sandbox's pending queue, keeping it within `maxPendingCommands` (oldest dropped). */
  private queueCommands(sandboxId: string, commands: readonly SandboxCommand[], position: "back" | "front" = "back"): void {
    const current = this.pendingCommands.get(sandboxId) ?? [];
    const queue = position === "front" ? [...commands, ...current] : [...current, ...commands];
    const overflow = queue.length - this.maxPendingCommands;
    if (overflow > 0) {
      const dropped = queue.splice(0, overflow);
      console.warn(
        `[sandbox-manager] pending command queue for sandbox ${sandboxId} is full; dropped ${dropped.length} oldest command(s)`,
      );
      for (const cmd of dropped) {
        // Forget a dropped START_RUN so the heartbeat reconciliation can re-dispatch that run.
        if (cmd.type === "START_RUN") this.dispatchedRuns.get(sandboxId)?.delete(cmd.runId);
      }
    }
    if (queue.length > 0) this.pendingCommands.set(sandboxId, queue);
    else this.pendingCommands.delete(sandboxId);
  }

  private markRunDispatched(sandboxId: string, runId: string): void {
    const set = this.dispatchedRuns.get(sandboxId) ?? new Set<string>();
    set.add(runId);
    this.dispatchedRuns.set(sandboxId, set);
  }

  async dispatchRun(
    sandbox: TaskSandboxRow,
    input: { runId: string; runSpecUrl: string; runToken: string },
  ): Promise<void> {
    const now = new Date();
    const nextStatus = sandbox.status === "IDLE" ? "ACTIVE" : sandbox.status;
    const touched = await this.deps.dbScope.forOrg(sandbox.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          ...(nextStatus !== sandbox.status ? { status: nextStatus } : {}),
          lastActivityAt: now,
        })
        .where(
          and(
            eq(taskSandboxes.orgId, sandbox.orgId),
            eq(taskSandboxes.id, sandbox.id),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning({ id: taskSandboxes.id }),
    );
    if (touched.length === 0) {
      // Never buffer a START_RUN for a sandbox that already stopped: nothing would ever drain it.
      throw new SandboxError(`Sandbox ${sandbox.id} is no longer active; cannot dispatch run ${input.runId}`);
    }

    this.markRunDispatched(sandbox.id, input.runId);
    await this.enqueueOrSend(sandbox.id, {
      type: "START_RUN",
      runId: input.runId,
      runSpecUrl: input.runSpecUrl,
      runToken: input.runToken,
    });
  }

  async sendRunControl(
    sandboxId: string,
    command: Extract<SandboxCommand, { type: "RUN_CONTROL" }>,
    orgId?: string,
  ): Promise<void> {
    if (!isUuid(sandboxId)) return;
    const resolvedOrgId = orgId ?? (await this.getSandbox(sandboxId))?.orgId;
    if (!resolvedOrgId) return;
    const touched = await this.deps.dbScope.forOrg(resolvedOrgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({ lastActivityAt: new Date() })
        .where(
          and(
            eq(taskSandboxes.orgId, resolvedOrgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning({ id: taskSandboxes.id }),
    );
    // A control for a stopped/unknown sandbox has no recipient; queueing it would leak the entry.
    if (touched.length === 0) return;
    await this.enqueueOrSend(sandboxId, command);
  }

  private async countActiveRunsOnSandbox(orgId: string, sandboxId: string): Promise<number> {
    return this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [agentRes, testRes, previewRes] = await Promise.all([
        tx
          .select({ count: count() })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
            ),
          ),
        tx
          .select({ count: count() })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ count: count() })
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.sandboxId, sandboxId),
              inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
            ),
          ),
      ]);

      return (
        Number(agentRes[0]?.count ?? 0) +
        Number(testRes[0]?.count ?? 0) +
        Number(previewRes[0]?.count ?? 0)
      );
    });
  }

  async onRunCompleted(sandboxId: string | null | undefined, runId: string): Promise<void> {
    if (!sandboxId || !isUuid(sandboxId)) return;
    this.dispatchedRuns.get(sandboxId)?.delete(runId);
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return;
    }

    const activeCount = await this.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const now = new Date();
    if (activeCount === 0) {
      const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ status: "IDLE", lastActivityAt: now })
          .where(
            and(
              eq(taskSandboxes.orgId, row.orgId),
              eq(taskSandboxes.id, sandboxId),
              inArray(taskSandboxes.status, ["STARTING", "ACTIVE"]),
            ),
          )
          .returning(),
      );
      if (updated) {
        await this.deps.bus.emit(
          row.taskId,
          "SANDBOX_IDLE",
          { sandboxId },
          { orgId: row.orgId, projectId: row.projectId },
        );
      }
    } else {
      await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ lastActivityAt: now })
          .where(and(eq(taskSandboxes.orgId, row.orgId), eq(taskSandboxes.id, sandboxId))),
      );
    }
  }

  async onSandboxReady(sandboxId: string, payload: SandboxReadyPayload): Promise<boolean> {
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return false;
    }

    const activeCount = await this.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const nextStatus = activeCount > 0 ? "ACTIVE" : "IDLE";
    const now = new Date();
    const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          status: nextStatus,
          ...(payload.workspaceHeadSha !== undefined ? { workspaceHeadSha: payload.workspaceHeadSha } : {}),
          setupComponentIds: payload.setupComponentIds,
          availableSkills: payload.availableSkills,
          lastActivityAt: now,
        })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated && nextStatus === "IDLE" && row.status !== "IDLE") {
      await this.deps.bus.emit(
        row.taskId,
        "SANDBOX_IDLE",
        { sandboxId },
        { orgId: row.orgId, projectId: row.projectId },
      );
    }
    return Boolean(updated);
  }

  async onSandboxHeartbeat(sandboxId: string, payload: SandboxHeartbeatPayload): Promise<boolean> {
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return false;
    }

    // The DB is the authority on whether the sandbox has work. A heartbeat is only liveness: it must
    // not push `lastActivityAt` forward on its own, or an idle sandbox would never reach its idle
    // timeout. Run ids the daemon reports but the DB no longer tracks do not count as activity either.
    const activeDbCount = await this.countActiveRunsOnSandbox(row.orgId, sandboxId);
    const nextStatus = payload.activeRunIds.length > 0 || activeDbCount > 0 ? "ACTIVE" : "IDLE";
    const now = new Date();

    const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({
          ...(row.status !== "STARTING" || nextStatus === "ACTIVE" ? { status: nextStatus } : {}),
          ...(payload.workspaceHeadSha !== undefined ? { workspaceHeadSha: payload.workspaceHeadSha } : {}),
          ...(payload.setupComponentIds.length > 0 ? { setupComponentIds: payload.setupComponentIds } : {}),
          ...(activeDbCount > 0 ? { lastActivityAt: now } : {}),
        })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, sandboxId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated && activeDbCount > 0) {
      await this.redispatchUndeliveredRuns(sandboxId, payload.activeRunIds).catch((err) => {
        console.warn(`[sandbox-manager] run re-dispatch failed for sandbox ${sandboxId}:`, errorMessage(err));
      });
    }

    return Boolean(updated);
  }

  /**
   * Re-sends START_RUN for runs the DB still expects to execute on `sandboxId` (agent/test runs
   * QUEUED or RUNNING, previews STARTING) that the daemon does not report as active and that this
   * process never dispatched, i.e. commands lost with a previous API process. Runs this process
   * already dispatched (sent or still queued) are left alone. The daemon ignores a START_RUN for a
   * run it is executing or has completed, so a redundant re-send is harmless.
   *
   * Called from every heartbeat; `daemonActiveRunIds` is the heartbeat's `activeRunIds`.
   * Returns the run ids that were re-dispatched.
   */
  async redispatchUndeliveredRuns(sandboxId: string, daemonActiveRunIds: readonly string[]): Promise<string[]> {
    const sandbox = await this.getSandbox(sandboxId);
    if (!sandbox || !SANDBOX_ACTIVE_STATUSES.includes(sandbox.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return [];
    }
    if (this.stopChains.has(sandboxId)) return [];

    const orgId = sandbox.orgId;
    const expected = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [agents, tests, previews] = await Promise.all([
        tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ id: testRuns.id })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
        tx
          .select({ id: taskPreviews.id })
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.sandboxId, sandboxId),
              eq(taskPreviews.status, "STARTING"),
            ),
          ),
      ]);
      return [...agents, ...tests, ...previews].map((r) => r.id);
    });

    const known = new Set<string>(daemonActiveRunIds);
    const dispatched = this.dispatchedRuns.get(sandboxId);
    const base = this.deps.workerControlPlaneUrl.replace(/\/+$/, "");
    const redispatched: string[] = [];

    for (const runId of expected) {
      if (known.has(runId) || dispatched?.has(runId)) continue;
      const refreshed = await this.refreshRunToken(sandboxId, runId);
      if (!refreshed) continue;
      // Re-check after the awaits: a concurrent dispatchRun may have delivered it meanwhile.
      if (this.dispatchedRuns.get(sandboxId)?.has(runId)) continue;
      this.markRunDispatched(sandboxId, runId);
      await this.enqueueOrSend(sandboxId, {
        type: "START_RUN",
        runId,
        runSpecUrl: `${base}/internal/runs/${runId}/spec`,
        runToken: refreshed.token,
      });
      redispatched.push(runId);
    }

    if (redispatched.length > 0) {
      console.warn(
        `[sandbox-manager] re-dispatched ${redispatched.length} run(s) unknown to sandbox ${sandboxId}: ${redispatched.join(", ")}`,
      );
    }
    return redispatched;
  }

  /**
   * Attaches an outbound SSE stream for `sandboxId`, closing any superseded stream
   * and flushing queued commands in FIFO order.
   */
  attachStream(sandboxId: string, sink: SandboxStreamSink): () => void {
    const previous = this.activeStreams.get(sandboxId);
    if (previous && previous !== sink) {
      previous.close();
    }
    this.activeStreams.set(sandboxId, sink);

    const queued = this.pendingCommands.get(sandboxId);
    if (queued && queued.length > 0) {
      this.pendingCommands.delete(sandboxId);
      void (async () => {
        for (let i = 0; i < queued.length; i += 1) {
          const cmd = queued[i]!;
          if (this.activeStreams.get(sandboxId) !== sink) {
            await this.requeueUndelivered(sandboxId, queued.slice(i));
            return;
          }
          try {
            await sink.send(cmd);
          } catch {
            await this.requeueUndelivered(sandboxId, queued.slice(i));
            return;
          }
        }
      })();
    }

    return () => {
      if (this.activeStreams.get(sandboxId) === sink) {
        this.activeStreams.delete(sandboxId);
      }
    };
  }

  /** Puts commands a stream failed to deliver back at the head of the queue, unless the sandbox is gone. */
  private async requeueUndelivered(sandboxId: string, remaining: readonly SandboxCommand[]): Promise<void> {
    if (remaining.length === 0) return;
    const stillActive = await this.isSandboxActive(sandboxId).catch(() => true);
    if (!stillActive) {
      this.forgetSandboxState(sandboxId);
      return;
    }
    this.queueCommands(sandboxId, remaining, "front");
  }

  async refreshSandboxToken(sandboxId: string): Promise<{ token: string; expiresAt: string } | null> {
    const row = await this.getSandbox(sandboxId);
    if (!row || !SANDBOX_ACTIVE_STATUSES.includes(row.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return null;
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.tokenTtlSec;
    const token = signSandboxToken(
      {
        orgId: row.orgId,
        sandboxId: row.id,
        taskId: row.taskId,
        projectId: row.projectId,
        iat,
        exp,
      },
      this.deps.runTokenSecret,
    );
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  async refreshRunToken(sandboxId: string, runId: string): Promise<{ token: string; expiresAt: string } | null> {
    const sandbox = await this.getSandbox(sandboxId);
    if (!sandbox || !SANDBOX_ACTIVE_STATUSES.includes(sandbox.status as (typeof SANDBOX_ACTIVE_STATUSES)[number])) {
      return null;
    }
    if (!isUuid(runId)) return null;

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.tokenTtlSec;
    const orgId = sandbox.orgId;

    const { agentRun, testRun, previewRow, task } = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [foundAgent] = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, orgId),
            eq(agentRuns.id, runId),
            eq(agentRuns.sandboxId, sandboxId),
            inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
          ),
        )
        .limit(1);
      if (foundAgent) {
        const [foundTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, foundAgent.taskId)))
          .limit(1);
        return { agentRun: foundAgent, testRun: null, previewRow: null, task: foundTask ?? null };
      }

      const [foundTest] = await tx
        .select()
        .from(testRuns)
        .where(
          and(
            eq(testRuns.orgId, orgId),
            eq(testRuns.id, runId),
            eq(testRuns.sandboxId, sandboxId),
            inArray(testRuns.status, ["QUEUED", "RUNNING"]),
          ),
        )
        .limit(1);
      if (foundTest) {
        const [foundTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, foundTest.taskId)))
          .limit(1);
        return { agentRun: null, testRun: foundTest, previewRow: null, task: foundTask ?? null };
      }

      const [foundPreview] = await tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, runId),
            eq(taskPreviews.sandboxId, sandboxId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .limit(1);
      return { agentRun: null, testRun: null, previewRow: foundPreview ?? null, task: null };
    });

    if (agentRun) {
      if (!task) return null;
      const runtime = await this.deps.registry.forProject(orgId, task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === agentRun.stageId);
      if (!stage) return null;

      const stageKind = StageKindSchema.parse(stage.kind);
      const runKind = RunKindSchema.parse(agentRun.agent);
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: agentRun.id,
          taskId: task.id,
          projectId: task.projectId,
          stageId: stage.id,
          stageKind,
          runKind,
          allowedBranch: task.branchName,
          iat,
          exp,
        },
        this.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    if (testRun) {
      if (!task) return null;
      const runtime = await this.deps.registry.forProject(orgId, task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === testRun.stageId);
      if (!stage) return null;

      const stageKind = StageKindSchema.parse(stage.kind);
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: testRun.id,
          taskId: task.id,
          projectId: task.projectId,
          stageId: stage.id,
          stageKind,
          runKind: stageKind === "VERIFY_COMPONENT" ? "VERIFY" : "COMMAND_GATE",
          allowedBranch: task.branchName,
          iat,
          exp,
        },
        this.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    if (previewRow) {
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: previewRow.id,
          taskId: previewRow.taskId ?? previewRow.id,
          projectId: previewRow.projectId,
          stageId: "preview",
          stageKind: "HUMAN_REVIEW",
          runKind: "PREVIEW",
          allowedBranch: previewRow.branchName,
          iat,
          exp,
        },
        this.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    return null;
  }

  async stopSandboxesForTask(orgId: string, taskId: string, reason = "Task stopped"): Promise<void> {
    await this.stopSandboxForTask(orgId, taskId, reason, {
      saveHandoff: false,
      forceImmediateStop: true,
    });
  }

  async stopSandboxForTask(
    orgId: string,
    taskId: string,
    reason: string,
    options?: { saveHandoff?: boolean; forceImmediateStop?: boolean },
  ): Promise<void> {
    if (!isUuid(taskId)) return;
    const rows = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(
          and(
            eq(taskSandboxes.orgId, orgId),
            eq(taskSandboxes.taskId, taskId),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        ),
    );

    for (const row of rows) {
      await this.stopSandboxRow(
        row,
        reason,
        options?.saveHandoff ?? true,
        options?.forceImmediateStop ?? false,
      );
    }
  }

  async stopSandboxRow(
    row: TaskSandboxRow,
    reason: string,
    saveHandoff = true,
    forceImmediateStop = false,
  ): Promise<void> {
    const existing = this.stopChains.get(row.id);
    if (existing) return existing;

    const work = (async () => {
      if (!forceImmediateStop && row.executionRef && this.activeStreams.has(row.id)) {
        await this.enqueueOrSend(row.id, {
          type: "SHUTDOWN",
          reason,
          saveHandoff,
        });
        const deadline = Date.now() + this.gracefulStopWaitMs;
        while (Date.now() < deadline) {
          // A failed inspect says nothing about the container: keep waiting out the grace window.
          const inspected = await this.inspectExecution(row.executionRef);
          if (inspected.ok && inspected.status.state !== "RUNNING") break;
          await delayMs(Math.min(GRACEFUL_STOP_POLL_MS, Math.max(10, deadline - Date.now())));
        }
      }

      if (row.executionRef) {
        await this.deps.executionPlane.stop(row.executionRef).catch((err) => {
          console.warn(`[sandbox-manager] Failed stopping sandbox ${row.id} (${row.executionRef}):`, err);
        });
      }

      const stream = this.activeStreams.get(row.id);
      if (stream) {
        this.activeStreams.delete(row.id);
        stream.close();
      }
      this.forgetSandboxState(row.id);

      const now = new Date();
      const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ status: "STOPPED", stoppedAt: now })
          .where(
            and(
              eq(taskSandboxes.orgId, row.orgId),
              eq(taskSandboxes.id, row.id),
              inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
            ),
          )
          .returning(),
      );

      if (updated) {
        await this.deps.bus.emit(
          row.taskId,
          "SANDBOX_STOPPED",
          { sandboxId: row.id, reason },
          { orgId: row.orgId, projectId: row.projectId },
        );
      }
    })().finally(() => {
      if (this.stopChains.get(row.id) === work) {
        this.stopChains.delete(row.id);
      }
    });

    this.stopChains.set(row.id, work);
    return work;
  }

  async reconcileSandboxes(): Promise<void> {
    const rows = await this.deps.dbScope.system().query((tx) =>
      tx
        .select()
        .from(taskSandboxes)
        .where(inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES])),
    );

    // Drop in-memory state for sandboxes that are no longer active (stopped or failed by any path).
    const activeIds = new Set(rows.map((row) => row.id));
    const tracked = new Set([
      ...this.pendingCommands.keys(),
      ...this.dispatchedRuns.keys(),
      ...this.missingSince.keys(),
    ]);
    for (const sandboxId of tracked) {
      if (activeIds.has(sandboxId)) continue;
      // Re-read: a sandbox created after the snapshot above is active and must keep its queue.
      const stillActive = await this.isSandboxActive(sandboxId).catch(() => true);
      if (!stillActive) this.forgetSandboxState(sandboxId);
    }

    for (const row of rows) {
      if (this.stopChains.has(row.id)) continue;

      if (!row.executionRef) {
        if (Date.now() - row.startedAt.getTime() > this.reconcileGraceMs) {
          const reason = "Sandbox never received an execution ref";
          await this.markSandboxFailed(row, reason);
        }
        continue;
      }

      const inspected = await this.inspectExecution(row.executionRef);
      if (!inspected.ok) {
        // Transient backend error (e.g. throttled DescribeTasks): the state is unknown, so neither
        // fail nor reap this cycle. Mirrors the pipeline's reconcileActiveRuns, which skips on throw.
        console.warn(
          `[sandbox-manager] inspect failed for sandbox ${row.id}; skipping this reconcile cycle:`,
          errorMessage(inspected.error),
        );
        continue;
      }
      const status = inspected.status;
      if (status.state === "EXITED" || status.state === "MISSING") {
        const firstSeen = this.missingSince.get(row.id) ?? Date.now();
        this.missingSince.set(row.id, firstSeen);
        const graceMs = status.state === "EXITED" ? 0 : this.reconcileGraceMs;
        if (Date.now() - firstSeen >= graceMs) {
          this.missingSince.delete(row.id);
          const reason = status.error ?? `Sandbox exited unexpectedly (${status.state})`;
          await this.markSandboxFailed(row, reason);
        }
        continue;
      }

      this.missingSince.delete(row.id);

      if (Date.now() - row.startedAt.getTime() >= this.maxLifetimeMs) {
        // Hard cap regardless of activity. Runs still on it are settled by the pipeline reconciler
        // once the execution is gone; the next run for the task provisions a fresh sandbox.
        await this.stopSandboxRow(row, "Maximum sandbox lifetime reached", true, false);
        continue;
      }

      const activeCount = await this.countActiveRunsOnSandbox(row.orgId, row.id);
      if (activeCount === 0) {
        const idleElapsedMs = Date.now() - row.lastActivityAt.getTime();
        if (idleElapsedMs >= row.idleTimeoutSec * 1000) {
          await this.stopSandboxRow(row, "Idle timeout reached", true, false);
        }
      }
    }
  }

  private async markSandboxFailed(row: TaskSandboxRow, reason: string): Promise<void> {
    const stream = this.activeStreams.get(row.id);
    if (stream) {
      this.activeStreams.delete(row.id);
      stream.close();
    }
    this.forgetSandboxState(row.id);

    // A FAILED row is no longer tracked by anything, so make sure its execution is not left running
    // (e.g. an ECS task that is unhealthy but alive). Stopping an already-gone execution is a no-op.
    if (row.executionRef) {
      await this.deps.executionPlane.stop(row.executionRef).catch((err) => {
        console.warn(`[sandbox-manager] Failed stopping failed sandbox ${row.id} (${row.executionRef}):`, errorMessage(err));
      });
    }

    const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .update(taskSandboxes)
        .set({ status: "FAILED", stoppedAt: new Date(), error: reason })
        .where(
          and(
            eq(taskSandboxes.orgId, row.orgId),
            eq(taskSandboxes.id, row.id),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning(),
    );

    if (updated) {
      await this.deps.bus.emit(
        row.taskId,
        "SANDBOX_FAILED",
        { sandboxId: row.id, error: reason },
        { orgId: row.orgId, projectId: row.projectId },
      );
      await this.deps.onSandboxDied?.(row.id, reason);
    }
  }

  async shutdown(): Promise<void> {
    for (const [sandboxId, stream] of this.activeStreams.entries()) {
      this.activeStreams.delete(sandboxId);
      stream.close();
    }
    this.pendingCommands.clear();
    this.dispatchedRuns.clear();
  }
}

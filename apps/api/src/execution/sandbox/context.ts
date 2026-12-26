import type { RunSpec, SandboxCommand } from "@sdlc-ai/shared";
import type { TaskSandboxRow } from "../../db/schema.js";
import type { DbScope } from "../../db/tenant.js";
import type { EventBus } from "../../events/bus.js";
import type { ProjectRegistry } from "../../integrations/project-registry.js";
import type { ExecutionPlane, ExecutionStatus } from "../../ports.js";
import type { RunTokenSecret } from "../run-tokens.js";

/**
 * Used only when a manager is built without these options; `WorkflowService` always passes the configured
 * values. Keep in step with the `TASK_SANDBOX_*` defaults in `env.ts`.
 */
const DEFAULT_SANDBOX_MODE = "persistent";
const DEFAULT_SANDBOX_IDLE_TIMEOUT_SEC = 1200;
const DEFAULT_SANDBOX_TOKEN_TTL_SEC = 3600;
const DEFAULT_GRACEFUL_STOP_WAIT_MS = 5_000;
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

export function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * In-memory, per-process sandbox state. There is exactly one instance per `TaskSandboxManager`, owned by its
 * `SandboxContext`; collaborators read and mutate it through `ctx.state` and never copy these maps.
 */
export class SandboxState {
  /** Per-Task promise chain serialising `ensureSandbox`. */
  readonly ensureChains = new Map<string, Promise<TaskSandboxRow>>();
  /** In-flight stop per sandbox, shared by concurrent callers. */
  readonly stopChains = new Map<string, Promise<void>>();
  readonly missingSince = new Map<string, number>();
  readonly activeStreams = new Map<string, SandboxStreamSink>();
  readonly pendingCommands = new Map<string, SandboxCommand[]>();
  /**
   * Run ids this process has handed a START_RUN for, per sandbox. Empty after an API restart, which is
   * how `redispatchUndeliveredRuns` recognises runs whose START_RUN was lost with the old process.
   */
  readonly dispatchedRuns = new Map<string, Set<string>>();
}

export interface SandboxSettings {
  readonly enabled: boolean;
  readonly idleTimeoutSec: number;
  readonly reconcileGraceMs: number;
  readonly gracefulStopWaitMs: number;
  readonly tokenTtlSec: number;
  readonly maxLifetimeMs: number;
  readonly maxPendingCommands: number;
  readonly inspectAttempts: number;
  readonly inspectRetryDelayMs: number;
}

function resolveSettings(deps: TaskSandboxManagerDeps, options: TaskSandboxManagerOptions): SandboxSettings {
  const mode = options.mode ?? DEFAULT_SANDBOX_MODE;
  return {
    enabled: options.enabled ?? (mode === "persistent" && deps.executionPlane.kind !== "fake"),
    idleTimeoutSec: options.idleTimeoutSec ?? DEFAULT_SANDBOX_IDLE_TIMEOUT_SEC,
    reconcileGraceMs: options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000,
    gracefulStopWaitMs: options.gracefulStopWaitMs ?? DEFAULT_GRACEFUL_STOP_WAIT_MS,
    tokenTtlSec: options.tokenTtlSec ?? DEFAULT_SANDBOX_TOKEN_TTL_SEC,
    maxLifetimeMs: Math.max(1, options.maxLifetimeSec ?? DEFAULT_SANDBOX_MAX_LIFETIME_SEC) * 1000,
    maxPendingCommands: Math.max(1, options.maxPendingCommands ?? DEFAULT_MAX_PENDING_COMMANDS),
    inspectAttempts: Math.max(1, options.inspectAttempts ?? DEFAULT_INSPECT_ATTEMPTS),
    inspectRetryDelayMs: Math.max(0, options.inspectRetryDelayMs ?? DEFAULT_INSPECT_RETRY_DELAY_MS),
  };
}

/** What the sandbox collaborators share: dependencies, resolved settings and the single owner of in-memory state. */
export class SandboxContext {
  readonly deps: TaskSandboxManagerDeps;
  readonly settings: SandboxSettings;
  readonly state = new SandboxState();

  constructor(deps: TaskSandboxManagerDeps, options: TaskSandboxManagerOptions) {
    this.deps = deps;
    this.settings = resolveSettings(deps, options);
  }

  /** Worker-facing control plane URL without trailing slashes. */
  get controlPlaneBaseUrl(): string {
    return this.deps.workerControlPlaneUrl.replace(/\/+$/, "");
  }

  /**
   * Inspects an execution without collapsing a failed call into "missing": a thrown `inspect`
   * (e.g. throttled DescribeTasks) is reported as `ok: false` so callers can skip instead of stopping.
   */
  async inspectExecution(executionRef: string, attempts = 1): Promise<SandboxInspectResult> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0 && this.settings.inspectRetryDelayMs > 0) await delayMs(this.settings.inspectRetryDelayMs);
      try {
        return { ok: true, status: await this.deps.executionPlane.inspect(executionRef) };
      } catch (err) {
        lastError = err;
      }
    }
    return { ok: false, error: lastError };
  }

  forgetSandboxState(sandboxId: string): void {
    this.state.pendingCommands.delete(sandboxId);
    this.state.dispatchedRuns.delete(sandboxId);
    this.state.missingSince.delete(sandboxId);
  }

  /** Detaches and closes the sandbox's command stream, if one is attached. */
  closeStream(sandboxId: string): void {
    const stream = this.state.activeStreams.get(sandboxId);
    if (stream) {
      this.state.activeStreams.delete(sandboxId);
      stream.close();
    }
  }
}

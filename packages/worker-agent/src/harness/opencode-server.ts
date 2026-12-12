import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  redactSecrets,
  type AgentSkillDto,
  type AgentSkillKind,
  type TokenUsage,
  type WorkerLogStream,
} from "@sdlc-ai/shared";
import { buildChildEnv } from "../child-env.js";
import { emptyTokenUsage, type QueuedSteer } from "../control.js";
import { runCommand } from "../shell.js";
import { relativizeRepoPath, type StepUsage } from "./event-formatter.js";
import { discoverRepoSkills, mergeDiscoveredSkills } from "./skills.js";
import {
  buildAgentMarkdown,
  buildFallbackContextPrompt,
  buildOpenCodeConfig,
  cleanupSdlcOpenCodeFiles,
  formatSteerContinuationPrompt,
  formatSteerLogSummary,
  getTrackedOpencodeAgentFiles,
  normalizeModel,
  splitProviderAndModel,
  type CommandRunner,
} from "./opencode.js";
import type {
  AgentHarness,
  HarnessMcpServerEntry,
  HarnessProviderEntry,
  HarnessResult,
  HarnessRunOptions,
} from "./types.js";

type JsonObject = Record<string, unknown>;

export interface OpenCodeServerManagerOptions {
  /** Pre-started server URL (primarily for unit tests). */
  baseUrl?: string;
  /** Basic auth password (username is always `opencode`). */
  password?: string;
  /** Path to `opencode.json` when spawning `opencode serve`. */
  configPath?: string;
  /** Config inputs used to generate `opencode.json` when `configPath` is omitted. */
  configSpec?: {
    models: readonly string[];
    llmProxyUrl: string;
    localApiKey: string;
    providers?: Record<string, HarnessProviderEntry>;
    mcpProxyUrl?: string;
    mcpServers?: readonly HarnessMcpServerEntry[];
  };
  opencodeBin?: string;
  fetchImpl?: typeof globalThis.fetch;
  startupTimeoutMs?: number;
}

export interface SessionEventSubscriber {
  onEvent(event: JsonObject): void;
  onSseReconnect?(): void;
  onServerCrash?(err: Error): void;
}

interface AgentFileLease {
  key: string;
  repoDir: string;
  agentFile: string;
  content: string;
  isTracked: boolean;
  priorTrackedContent: string | null;
  refs: number;
}

async function findFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (!port) reject(new Error("Failed to allocate port for opencode serve"));
        else resolve(port);
      });
    });
  });
}

function asObject(val: unknown): JsonObject | null {
  return val !== null && typeof val === "object" && !Array.isArray(val) ? (val as JsonObject) : null;
}

function asString(val: unknown): string | null {
  return typeof val === "string" ? val : null;
}

function asNonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

function asNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function parseStepUsageFromData(data: JsonObject): StepUsage | null {
  const tokens = asObject(data.tokens);
  const cost = asNumber(data.cost);
  if (!tokens && cost === null) return null;
  const cache = asObject(tokens?.cache);
  return {
    inputTokens: asNonNegInt(tokens?.input),
    outputTokens: asNonNegInt(tokens?.output),
    reasoningTokens: asNonNegInt(tokens?.reasoning),
    cacheReadTokens: asNonNegInt(cache?.read),
    cacheWriteTokens: asNonNegInt(cache?.write),
    costUsd: cost !== null && cost >= 0 ? cost : null,
  };
}

function formatToolSummaryLine(
  toolName: string,
  input: JsonObject | undefined,
  repoDir: string,
  durationMs: number | null,
  errorMsg: string | null,
): { text: string; stream: WorkerLogStream } {
  const name = toolName || "tool";
  const dur = durationMs !== null ? ` (${durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`})` : "";
  const rawTarget =
    asString(input?.command) ??
    asString(input?.filePath) ??
    asString(input?.path) ??
    asString(input?.pattern) ??
    asString(input?.url) ??
    "";
  const target =
    name === "bash" || name === "shell"
      ? rawTarget.replace(/\s+/g, " ").trim().slice(0, 120)
      : rawTarget
        ? relativizeRepoPath(rawTarget, repoDir)
        : "";
  const subject = target ? ` ${target}` : "";
  if (errorMsg) {
    const cleanErr = errorMsg.replace(/\s+/g, " ").trim().slice(0, 200);
    return { text: `[tool] ${name}${subject} failed${dur}: ${cleanErr}`, stream: "stderr" };
  }
  return { text: `[tool] ${name}${subject}${dur}`, stream: "stdout" };
}

/**
 * Supervises one `opencode serve` daemon and multiplexes its global `/api/event`
 * SSE stream across any number of concurrent OpenCode sessions.
 */
export class OpenCodeServerManager {
  private readonly opencodeBin: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly startupTimeoutMs: number;
  private readonly externalBaseUrl?: string;
  private readonly password: string;
  private readonly configPath?: string;
  private readonly configSpec?: OpenCodeServerManagerOptions["configSpec"];

  private generatedConfigPath: string | null = null;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private startingPromise: Promise<void> | null = null;
  private stopping = false;
  private sseAbort: AbortController | null = null;
  private sseTask: Promise<void> | null = null;

  private readonly subscribers = new Map<string, SessionEventSubscriber>();
  private readonly agentLeases = new Map<string, AgentFileLease>();
  private readonly repoMutexes = new Map<string, Promise<void>>();

  constructor(options: OpenCodeServerManagerOptions = {}) {
    this.opencodeBin = options.opencodeBin ?? "opencode";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.externalBaseUrl = options.baseUrl?.replace(/\/+$/, "");
    this.password = options.password ?? randomBytes(24).toString("hex");
    this.configPath = options.configPath;
    this.configSpec = options.configSpec;
  }

  get authHeader(): string {
    return `Basic ${Buffer.from(`opencode:${this.password}`, "utf8").toString("base64")}`;
  }

  get serverUrl(): string {
    if (!this.baseUrl) throw new Error("OpenCodeServerManager is not started");
    return this.baseUrl;
  }

  async ensureStarted(): Promise<void> {
    if (this.stopping) throw new Error("OpenCodeServerManager is stopping");
    if (this.baseUrl && (this.externalBaseUrl || (this.child && this.child.exitCode === null))) {
      return;
    }
    if (this.startingPromise) {
      await this.startingPromise;
      return;
    }
    this.startingPromise = this.startInternal().finally(() => {
      this.startingPromise = null;
    });
    await this.startingPromise;
  }

  private async startInternal(): Promise<void> {
    if (this.externalBaseUrl) {
      this.baseUrl = this.externalBaseUrl;
      await this.waitForReady(this.baseUrl);
      this.startSseLoop();
      return;
    }

    let cfgPath = this.configPath;
    if (!cfgPath && this.configSpec) {
      const primaryModel = this.configSpec.models[0] ?? "opencode/deepseek-v4.1-flash-free";
      const extraModels = this.configSpec.models.slice(1);
      const cfg = buildOpenCodeConfig(
        normalizeModel(primaryModel),
        this.configSpec.llmProxyUrl,
        this.configSpec.localApiKey,
        this.configSpec.providers,
        this.configSpec.mcpProxyUrl,
        this.configSpec.mcpServers,
        extraModels,
      );
      cfgPath = path.join(os.tmpdir(), `sdlc-opencode-serve-${process.pid}-${randomBytes(4).toString("hex")}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
      this.generatedConfigPath = cfgPath;
    }

    const port = await findFreeLoopbackPort();
    const url = `http://127.0.0.1:${port}`;
    // `opencode serve` (and therefore the agent's shell tool) never inherits control-plane
    // credentials: it only receives the daemon-local proxy key, which is useless off-box.
    const env: NodeJS.ProcessEnv = buildChildEnv({
      OPENCODE_SERVER_PASSWORD: this.password,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ...(cfgPath ? { OPENCODE_CONFIG: cfgPath } : {}),
      ...(this.configSpec ? { OPENCODE_API_KEY: this.configSpec.localApiKey } : {}),
    });

    const child = spawn(this.opencodeBin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;

    let earlyExitErr: Error | null = null;
    child.once("exit", (code, sig) => {
      if (this.child === child) {
        this.child = null;
      }
      const err = new Error(`opencode serve exited unexpectedly (code=${code ?? "null"}, signal=${sig ?? "null"})`);
      earlyExitErr = err;
      if (!this.stopping) {
        this.baseUrl = null;
        for (const sub of this.subscribers.values()) {
          sub.onServerCrash?.(err);
        }
      }
    });
    child.once("error", (err) => {
      earlyExitErr = err;
    });

    await this.waitForReady(url, () => earlyExitErr);
    this.baseUrl = url;
    this.startSseLoop();
  }

  private async waitForReady(url: string, getEarlyError?: () => Error | null): Promise<void> {
    const deadline = Date.now() + this.startupTimeoutMs;
    let lastErr: string | null = null;
    while (Date.now() < deadline && !this.stopping) {
      const early = getEarlyError?.();
      if (early) throw early;
      try {
        const res = await this.fetchImpl(`${url}/api/info`, {
          headers: { Authorization: this.authHeader },
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) return;
        lastErr = `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for opencode serve readiness (${lastErr ?? "unknown"})`);
  }

  private startSseLoop(): void {
    if (this.sseTask) return;
    const ac = new AbortController();
    this.sseAbort = ac;

    this.sseTask = (async () => {
      let attempt = 0;
      let hasConnectedOnce = false;
      while (!this.stopping && !ac.signal.aborted) {
        const baseUrl = this.baseUrl;
        if (!baseUrl) break;
        try {
          const res = await this.fetchImpl(`${baseUrl}/api/event`, {
            headers: {
              Authorization: this.authHeader,
              Accept: "text/event-stream",
            },
            signal: ac.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`SSE subscribe failed with HTTP ${res.status}`);
          }
          attempt = 0;
          if (hasConnectedOnce) {
            for (const sub of this.subscribers.values()) {
              sub.onSseReconnect?.();
            }
          }
          hasConnectedOnce = true;

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (!this.stopping && !ac.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const chunks = buffer.split(/\r?\n\r?\n/);
            buffer = chunks.pop() ?? "";
            for (const chunk of chunks) {
              this.dispatchSseChunk(chunk);
            }
          }
        } catch {
          if (this.stopping || ac.signal.aborted) break;
        }

        if (this.stopping || ac.signal.aborted) break;
        attempt += 1;
        const delayMs = Math.min(5000, 200 * 2 ** Math.min(attempt, 4));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    })().finally(() => {
      this.sseTask = null;
    });
  }

  private dispatchSseChunk(rawChunk: string): void {
    const dataLines: string[] = [];
    for (const line of rawChunk.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join("\n").trim();
    if (!rawJson) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    const event = asObject(parsed);
    if (!event) return;
    const data = asObject(event.data);
    const sid = asString(data?.sessionID) ?? asString(event.sessionID);
    if (!sid) return;
    const sub = this.subscribers.get(sid);
    if (sub) {
      sub.onEvent(event);
    }
  }

  subscribeSession(sessionId: string, subscriber: SessionEventSubscriber): () => void {
    this.subscribers.set(sessionId, subscriber);
    return () => {
      if (this.subscribers.get(sessionId) === subscriber) {
        this.subscribers.delete(sessionId);
      }
    };
  }

  async requestJson<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    timeoutMs = 15_000,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    await this.ensureStarted();
    const url = `${this.serverUrl}${apiPath}`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: this.authHeader,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`opencode ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 400)}`);
    }
    const text = await res.text();
    if (!text.trim()) return {} as T;
    return JSON.parse(text) as T;
  }

  private async withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
    const resolved = path.resolve(repoDir);
    const prev = this.repoMutexes.get(resolved) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.repoMutexes.set(resolved, tail);
    try {
      return await next;
    } finally {
      if (this.repoMutexes.get(resolved) === tail) {
        this.repoMutexes.delete(resolved);
      }
    }
  }

  /**
   * Acquires a ref-counted `.opencode/agent/<name>.md` lease so parallel sessions
   * sharing a detached review worktree never clobber or delete each other's files.
   */
  async acquireAgentFile(
    repoDir: string,
    agentName: string,
    description: string,
    permissionMode: HarnessRunOptions["permissionMode"],
    rolePrompt: string,
  ): Promise<() => Promise<void>> {
    const resolvedRepo = path.resolve(repoDir);
    const agentFile = path.join(resolvedRepo, ".opencode", "agent", `${agentName}.md`);
    const leaseKey = `${resolvedRepo}::${agentName}`;
    const content = buildAgentMarkdown(description, permissionMode, rolePrompt);

    await this.withRepoLock(resolvedRepo, async () => {
      const existing = this.agentLeases.get(leaseKey);
      if (existing) {
        existing.refs += 1;
        if (existing.content !== content) {
          fs.writeFileSync(existing.agentFile, content, "utf8");
          existing.content = content;
          await this.evictLocationCache(resolvedRepo);
        }
        return;
      }

      const tracked = await getTrackedOpencodeAgentFiles(resolvedRepo);
      const isTracked = tracked.has(path.resolve(agentFile));
      const priorTrackedContent =
        isTracked && fs.existsSync(agentFile) ? fs.readFileSync(agentFile, "utf8") : null;

      fs.mkdirSync(path.dirname(agentFile), { recursive: true });
      fs.writeFileSync(agentFile, content, "utf8");
      this.agentLeases.set(leaseKey, {
        key: leaseKey,
        repoDir: resolvedRepo,
        agentFile,
        content,
        isTracked,
        priorTrackedContent,
        refs: 1,
      });
      await this.evictLocationCache(resolvedRepo);
    });

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.withRepoLock(resolvedRepo, async () => {
        const lease = this.agentLeases.get(leaseKey);
        if (!lease) return;
        lease.refs -= 1;
        if (lease.refs > 0) return;

        this.agentLeases.delete(leaseKey);
        if (lease.priorTrackedContent !== null) {
          try {
            fs.writeFileSync(lease.agentFile, lease.priorTrackedContent, "utf8");
          } catch {
            // Ignore restore failure.
          }
          return;
        }

        // Only prune `.opencode/agent` and `.opencode` when no other active leases remain in this repoDir.
        const anySiblingInRepo = [...this.agentLeases.values()].some((l) => l.repoDir === resolvedRepo);
        if (anySiblingInRepo) {
          if (!lease.isTracked) {
            try {
              fs.unlinkSync(lease.agentFile);
            } catch {
              // Ignore already deleted file.
            }
          }
        } else {
          await cleanupSdlcOpenCodeFiles(resolvedRepo, [lease.agentFile]);
        }
      });
    };
  }

  private async evictLocationCache(repoDir: string): Promise<void> {
    if (!this.baseUrl) return;
    try {
      const qs = `location[directory]=${encodeURIComponent(repoDir)}`;
      await this.fetchImpl(`${this.baseUrl}/api/debug/location?${qs}`, {
        method: "DELETE",
        headers: { Authorization: this.authHeader },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // Best-effort cache eviction.
    }
  }

  async listSkillsAndCommands(repoDir: string): Promise<AgentSkillDto[]> {
    const repoSkills = discoverRepoSkills(repoDir);
    const qs = `location[directory]=${encodeURIComponent(path.resolve(repoDir))}`;
    const [skillsRes, commandsRes] = await Promise.all([
      this.requestJson<{ data?: Array<{ id?: string; name?: string; description?: string }> }>(
        "GET",
        `/api/skill?${qs}`,
        undefined,
        5000,
      ).catch(() => ({ data: [] })),
      this.requestJson<{ data?: Array<{ name?: string; description?: string }> }>(
        "GET",
        `/api/command?${qs}`,
        undefined,
        5000,
      ).catch(() => ({ data: [] })),
    ]);

    const serverSkills: AgentSkillDto[] = (skillsRes.data ?? [])
      .filter((s) => Boolean(s.name || s.id))
      .map((s) => ({
        id: (s.id ?? s.name)!,
        name: (s.name ?? s.id)!,
        description: s.description ?? "",
        kind: "skill",
        source: "opencode",
      }));

    const serverCommands: AgentSkillDto[] = (commandsRes.data ?? [])
      .filter((c) => Boolean(c.name))
      .map((c) => ({
        id: c.name!,
        name: c.name!,
        description: c.description ?? "",
        kind: "command",
        source: "opencode",
      }));

    return mergeDiscoveredSkills(serverSkills, serverCommands, repoSkills);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.sseAbort?.abort();
    this.sseAbort = null;
    if (this.sseTask) {
      await this.sseTask.catch(() => undefined);
    }

    const child = this.child;
    this.child = null;
    this.baseUrl = null;
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
          resolve();
        }, 3000);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (this.generatedConfigPath) {
      try {
        fs.unlinkSync(this.generatedConfigPath);
      } catch {
        // Ignore cleanup failure.
      }
      this.generatedConfigPath = null;
    }
  }
}

interface SessionInfoResponse {
  data?: {
    id?: string;
    outcome?: "succeeded" | "failed" | "interrupted";
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
  };
}

interface SessionMessagesResponse {
  data?: Array<{
    id?: string;
    type?: string;
    text?: string;
    content?: Array<{ type?: string; text?: string }>;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
    cost?: number;
  }>;
}

/**
 * `AgentHarness` backed by a long-lived `opencode serve` process.
 * Multiple concurrent sessions (e.g. parallel `AGENT_REVIEW` reviewers) run
 * concurrently over HTTP + a single multiplexed `/api/event` SSE stream.
 */
export class OpenCodeServerHarness implements AgentHarness {
  constructor(
    private readonly server: OpenCodeServerManager,
    private readonly execCommand: CommandRunner = runCommand,
  ) {}

  async run(options: HarnessRunOptions): Promise<HarnessResult> {
    const fullModel = normalizeModel(options.model);
    const modelRef = splitProviderAndModel(fullModel);
    const releaseAgentFile = await this.server.acquireAgentFile(
      options.repoDir,
      options.agentName,
      options.agentDescription,
      options.permissionMode,
      options.agentRolePrompt,
    );

    const mcpSecrets = (options.mcpServers ?? []).flatMap((srv) =>
      srv.type === "local" && srv.environment ? Object.values(srv.environment).filter((v) => v.length >= 4) : [],
    );
    const secrets = [
      options.runToken,
      ...(options.secrets ?? []),
      ...Object.values(options.env ?? {}).filter((v) => v.length >= 4),
      ...mcpSecrets,
    ].filter((s) => s.length > 0);
    const scrub = (s: string): string => (secrets.length > 0 ? redactSecrets(s, secrets) : s);
    const scrubValue = (val: unknown): unknown => {
      if (typeof val === "string") return scrub(val);
      if (Array.isArray(val)) return val.map(scrubValue);
      if (val !== null && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = scrubValue(v);
        }
        return out;
      }
      return val;
    };
    const capOutput = (raw: string | null): string | null => {
      if (!raw) return null;
      const clean = scrub(raw);
      return clean.length <= 32_768 ? clean : `${clean.slice(0, 32_768)}\n… [truncated]`;
    };

    const totalUsage: TokenUsage = emptyTokenUsage();
    const recordStepUsage = (step: StepUsage): void => {
      totalUsage.inputTokens += step.inputTokens;
      totalUsage.outputTokens += step.outputTokens;
      totalUsage.reasoningTokens += step.reasoningTokens;
      totalUsage.cacheReadTokens += step.cacheReadTokens;
      totalUsage.cacheWriteTokens += step.cacheWriteTokens;
      if (step.costUsd !== null) {
        totalUsage.costUsd = (totalUsage.costUsd ?? 0) + step.costUsd;
      }
      options.control?.addStepUsage(step);
    };

    const createSession = async (): Promise<string> => {
      const created = await this.server.requestJson<SessionInfoResponse>("POST", "/api/session", {
        title: `${options.agentName}:${options.runId.slice(0, 8)}`,
        agent: options.agentName,
        model: {
          providerID: modelRef.provider,
          id: modelRef.modelId,
          ...(modelRef.variant ? { variant: modelRef.variant } : {}),
        },
        location: { directory: path.resolve(options.repoDir) },
      });
      const id = created.data?.id;
      if (!id) throw new Error("opencode POST /api/session did not return session id");
      return id;
    };

    const sessionExists = async (sid: string): Promise<boolean> => {
      try {
        const res = await this.server.requestJson<SessionInfoResponse>("GET", `/api/session/${encodeURIComponent(sid)}`);
        return Boolean(res.data?.id);
      } catch {
        return false;
      }
    };

    /**
     * Asks the server to stop a session and waits for the acknowledgement. Used on
     * every cancellation path so an aborted run never leaves a session executing.
     */
    const interruptSession = async (sid: string): Promise<void> => {
      await this.server
        .requestJson("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`, undefined, 5000)
        .catch(() => undefined);
    };

    const runTurn = async (
      sessionId: string,
      promptText: string,
      timeoutMs: number,
      signal: AbortSignal | undefined,
      promptSkill?: { skillName: string; skillKind: AgentSkillKind | null } | null,
    ): Promise<{
      text: string;
      exitCode: number;
      timedOut: boolean;
      cancelled: boolean;
      serverFailed: boolean;
    }> => {
      const textBuffers = new Map<string, string>();
      const completedTextParts = new Map<string, string>();
      const reasoningBuffers = new Map<string, string>();
      const toolCalls = new Map<string, { name: string; input?: JsonObject; startedAt?: number }>();
      const seenStepIds = new Set<string>();
      const resolvedRepo = path.resolve(options.repoDir);

      const emitCompletedLines = (key: string, chunk: string): void => {
        const prev = textBuffers.get(key) ?? "";
        const combined = prev + chunk;
        const lines = combined.split(/\r?\n/);
        const remainder = lines.pop() ?? "";
        textBuffers.set(key, remainder);
        for (const l of lines) {
          const trimmedEnd = l.trimEnd();
          if (trimmedEnd.trim().length > 0) {
            options.onLine(scrub(trimmedEnd), "stdout");
          }
        }
      };

      const flushTextKey = (key: string): void => {
        const rem = textBuffers.get(key);
        textBuffers.delete(key);
        if (rem && rem.trim().length > 0) {
          options.onLine(scrub(rem.trimEnd()), "stdout");
        }
      };

      return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let serverFailed = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let reconcilePollTimer: ReturnType<typeof setInterval> | null = null;
        let unsubscribe: (() => void) | null = null;
        /** Settles once the server has answered (or failed) the prompt request. */
        let promptRequest: Promise<void> | null = null;
        let promptRequestSettled = false;

        const cleanup = (): void => {
          options.control?.setLiveSteerHandler(null);
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (reconcilePollTimer) {
            clearInterval(reconcilePollTimer);
            reconcilePollTimer = null;
          }
          signal?.removeEventListener("abort", onAbort);
          unsubscribe?.();
          unsubscribe = null;
        };

        const finish = (exitCode: number, fallbackText = ""): void => {
          if (settled) return;
          settled = true;
          cleanup();
          for (const key of [...textBuffers.keys()]) {
            flushTextKey(key);
          }
          const streamedText = [...completedTextParts.values()].join("\n").trim();
          resolve({
            text: scrub(streamedText || fallbackText),
            exitCode,
            timedOut,
            cancelled,
            serverFailed,
          });
        };

        const interruptRemote = (): void => {
          void interruptSession(sessionId);
          // The prompt request may still be in flight: an interrupt that reaches the
          // server before the prompt is accepted would be a no-op and leave the
          // session running unobserved. Interrupt again once the prompt has landed.
          if (promptRequest && !promptRequestSettled) {
            void promptRequest.then(() => interruptSession(sessionId));
          }
        };

        const onAbort = (): void => {
          cancelled = true;
          interruptRemote();
          finish(1);
        };

        const reconcileSessionState = async (): Promise<void> => {
          if (settled) return;
          try {
            const info = await this.server.requestJson<SessionInfoResponse>(
              "GET",
              `/api/session/${encodeURIComponent(sessionId)}`,
              undefined,
              5000,
            );
            const outcome = info.data?.outcome;
            if (!outcome) return;

            let assistantText = "";
            if (completedTextParts.size === 0) {
              const msgs = await this.server
                .requestJson<SessionMessagesResponse>(
                  "GET",
                  `/api/session/${encodeURIComponent(sessionId)}/message?limit=10`,
                  undefined,
                  5000,
                )
                .catch(() => null);
              const latestAssistant = msgs?.data?.find((m) => m.type === "assistant");
              if (latestAssistant?.content) {
                assistantText = latestAssistant.content
                  .filter((p) => p.type === "text" && typeof p.text === "string")
                  .map((p) => p.text ?? "")
                  .join("\n")
                  .trim();
                if (assistantText) {
                  for (const line of assistantText.split(/\r?\n/)) {
                    if (line.trim().length > 0) options.onLine(scrub(line.trimEnd()), "stdout");
                  }
                }
              }
            }

            if (totalUsage.inputTokens === 0 && totalUsage.outputTokens === 0 && info.data?.tokens) {
              const t = info.data.tokens;
              recordStepUsage({
                inputTokens: asNonNegInt(t.input),
                outputTokens: asNonNegInt(t.output),
                reasoningTokens: asNonNegInt(t.reasoning),
                cacheReadTokens: asNonNegInt(t.cache?.read),
                cacheWriteTokens: asNonNegInt(t.cache?.write),
                costUsd: typeof info.data.cost === "number" ? info.data.cost : null,
              });
            }

            if (outcome === "succeeded") {
              finish(0, assistantText);
            } else if (outcome === "interrupted") {
              cancelled = true;
              finish(1, assistantText);
            } else {
              serverFailed = true;
              finish(1, assistantText);
            }
          } catch {
            // Keep waiting for SSE or next reconcile tick.
          }
        };

        unsubscribe = this.server.subscribeSession(sessionId, {
          onEvent: (event) => {
            if (settled) return;
            const type = asString(event.type) ?? "";
            const data = asObject(event.data) ?? {};
            const msgId = asString(data.assistantMessageID) ?? "msg";
            const ordinal = typeof data.ordinal === "number" ? String(data.ordinal) : "0";
            const partKey = `${msgId}:${ordinal}`;

            if (type === "session.text.delta") {
              const delta = asString(data.delta);
              if (delta) {
                emitCompletedLines(partKey, delta);
                const nextFull = `${completedTextParts.get(partKey) ?? ""}${delta}`;
                completedTextParts.set(partKey, nextFull);
                options.onChatEvent?.({
                  itemKey: `text:${partKey}`,
                  kind: "assistant",
                  role: "assistant",
                  text: scrub(nextFull),
                });
              }
              return;
            }

            if (type === "session.text.ended") {
              const full = asString(data.text);
              if (full !== null && !completedTextParts.has(partKey)) {
                emitCompletedLines(partKey, full);
              }
              if (full !== null) {
                completedTextParts.set(partKey, full);
                if (full.trim().length > 0) {
                  options.onChatEvent?.({
                    itemKey: `text:${partKey}`,
                    kind: "assistant",
                    role: "assistant",
                    text: scrub(full),
                  });
                }
              }
              flushTextKey(partKey);
              return;
            }

            if (type === "session.reasoning.delta") {
              const delta = asString(data.delta);
              if (delta) {
                const nextReasoning = `${reasoningBuffers.get(partKey) ?? ""}${delta}`;
                reasoningBuffers.set(partKey, nextReasoning);
                if (nextReasoning.trim().length > 0) {
                  options.onChatEvent?.({
                    itemKey: `thinking:${partKey}`,
                    kind: "thinking",
                    role: "assistant",
                    text: scrub(nextReasoning.trim()),
                  });
                }
              }
              return;
            }

            if (type === "session.reasoning.ended") {
              const full = asString(data.text) ?? reasoningBuffers.get(partKey) ?? "";
              reasoningBuffers.delete(partKey);
              const cleaned = full.trim();
              if (cleaned.length > 0) {
                options.onLine(scrub(`Thinking: ${cleaned}`), "stdout");
                options.onChatEvent?.({
                  itemKey: `thinking:${partKey}`,
                  kind: "thinking",
                  role: "assistant",
                  text: scrub(cleaned),
                });
              }
              return;
            }

            if (type === "session.tool.input.started") {
              const id = asString(data.id);
              const name = asString(data.name) ?? "tool";
              if (id) {
                toolCalls.set(id, { name, startedAt: Date.now() });
                options.onChatEvent?.({
                  itemKey: `tool:${id}`,
                  kind: "tool",
                  role: "assistant",
                  text: `Tool ${name}`,
                  toolName: name,
                  toolStatus: "running",
                });
              }
              return;
            }

            if (type === "session.tool.called") {
              const id = asString(data.id);
              const input = asObject(data.input) ?? undefined;
              if (id) {
                const prev = toolCalls.get(id) ?? { name: asString(data.name) ?? "tool", startedAt: Date.now() };
                toolCalls.set(id, { ...prev, input });
                const runningSummary = formatToolSummaryLine(prev.name, input, resolvedRepo, null, null);
                options.onChatEvent?.({
                  itemKey: `tool:${id}`,
                  kind: "tool",
                  role: "assistant",
                  text: scrub(runningSummary.text),
                  toolName: prev.name,
                  toolStatus: "running",
                  toolInput: input ? (scrubValue(input) as Record<string, unknown>) : null,
                });
              }
              return;
            }

            if (type === "session.tool.success" || type === "session.tool.failed") {
              const id = asString(data.id);
              const info = id ? toolCalls.get(id) : undefined;
              if (id) toolCalls.delete(id);
              const dur = info?.startedAt ? Date.now() - info.startedAt : null;
              const errObj = asObject(data.error);
              const errMsg =
                type === "session.tool.failed"
                  ? (asString(errObj?.message) ?? asString(data.error) ?? "tool failed")
                  : null;
              const toolName = info?.name ?? asString(data.name) ?? "tool";
              const toolInput = info?.input ?? asObject(data.input) ?? undefined;
              const formatted = formatToolSummaryLine(
                toolName,
                toolInput,
                resolvedRepo,
                dur,
                errMsg,
              );
              options.onLine(scrub(formatted.text), formatted.stream);
              const rawOut =
                asString(data.output) ??
                asString(asObject(data.metadata)?.diff) ??
                errMsg;
              options.onChatEvent?.({
                itemKey: id ? `tool:${id}` : null,
                kind: "tool",
                role: "assistant",
                text: scrub(formatted.text),
                toolName,
                toolStatus: type === "session.tool.failed" ? "failed" : "completed",
                toolInput: toolInput ? (scrubValue(toolInput) as Record<string, unknown>) : null,
                toolOutput: capOutput(rawOut),
                durationMs: dur !== null ? Math.max(0, Math.round(dur)) : null,
              });
              return;
            }

            if (type === "session.step.ended") {
              if (!seenStepIds.has(msgId)) {
                seenStepIds.add(msgId);
                const usage = parseStepUsageFromData(data);
                if (usage) recordStepUsage(usage);
              }
              return;
            }

            if (type === "permission.asked") {
              const reqId = asString(data.id) ?? asString(data.requestID);
              if (reqId) {
                void this.server
                  .requestJson(
                    "POST",
                    `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(reqId)}/reply`,
                    { decision: "reject", message: "Permission denied in headless SDLC worker" },
                    5000,
                  )
                  .catch((err) => {
                    options.onLine(
                      scrub(
                        `[stderr] Failed to reject permission ${reqId}: ${err instanceof Error ? err.message : String(err)}`,
                      ),
                      "stderr",
                    );
                  });
              }
              return;
            }

            if (type === "session.execution.succeeded") {
              finish(0);
              return;
            }

            if (type === "session.execution.interrupted") {
              cancelled = true;
              finish(1);
              return;
            }

            if (type === "session.execution.failed") {
              const errObj = asObject(data.error);
              const errMsg = asString(errObj?.message) ?? asString(data.message) ?? "OpenCode execution failed";
              options.onLine(scrub(`[stderr] ${errMsg}`), "stderr");
              options.onChatEvent?.({
                kind: "error",
                role: "system",
                text: scrub(errMsg),
              });
              serverFailed = true;
              finish(1);
            }
          },
          onSseReconnect: () => {
            void reconcileSessionState();
          },
          onServerCrash: (err) => {
            options.onLine(scrub(`[stderr] ${err.message}`), "stderr");
            serverFailed = true;
            finish(1);
          },
        });

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        timer = setTimeout(() => {
          timedOut = true;
          interruptRemote();
          finish(1);
        }, Math.max(1000, timeoutMs));
        timer.unref?.();

        // Safety poll in case session.execution.succeeded is missed across a reconnect.
        reconcilePollTimer = setInterval(() => {
          void reconcileSessionState();
        }, 15_000);
        reconcilePollTimer.unref?.();

        options.control?.setLiveSteerHandler(async (steer: QueuedSteer) => {
          if (settled || cancelled || timedOut) return false;
          const delivery = steer.delivery === "queue" ? "queue" : "steer";
          try {
            if (steer.skillKind === "command" && steer.skillName) {
              await this.server.requestJson(
                "POST",
                `/api/session/${encodeURIComponent(sessionId)}/command`,
                {
                  name: steer.skillName,
                  text: steer.message,
                  delivery,
                },
                10_000,
                signal,
              );
            } else {
              await this.server.requestJson(
                "POST",
                `/api/session/${encodeURIComponent(sessionId)}/prompt`,
                {
                  text: steer.message,
                  delivery,
                  ...(steer.skillName ? { skills: [{ id: steer.skillName }] } : {}),
                },
                10_000,
                signal,
              );
            }
            options.onLine(scrub(formatSteerLogSummary([steer.message])), "system");
            return true;
          } catch {
            return false;
          }
        });

        const promptTimeoutMs = Math.min(Math.max(timeoutMs, 15_000), 300_000);
        const promptEndpoint =
          promptSkill?.skillKind === "command" && promptSkill.skillName
            ? `/api/session/${encodeURIComponent(sessionId)}/command`
            : `/api/session/${encodeURIComponent(sessionId)}/prompt`;
        const promptBody =
          promptSkill?.skillKind === "command" && promptSkill.skillName
            ? { name: promptSkill.skillName, text: promptText }
            : {
                text: promptText,
                ...(promptSkill?.skillName ? { skills: [{ id: promptSkill.skillName }] } : {}),
              };
        // Deliberately not tied to `signal`: aborting the HTTP request does not tell us
        // whether the server accepted the prompt. Cancellation goes through
        // `interruptRemote`, which re-sends the interrupt after this request settles.
        promptRequest = this.server
          .requestJson("POST", promptEndpoint, promptBody, promptTimeoutMs)
          .then(
            () => {
              promptRequestSettled = true;
            },
            (err: unknown) => {
              promptRequestSettled = true;
              if (settled) return;
              options.onLine(scrub(`[stderr] ${err instanceof Error ? err.message : String(err)}`), "stderr");
              serverFailed = true;
              finish(1);
            },
          );
      });
    };

    try {
      let remainingTimeoutMs = options.timeoutMs;
      let serverCrashRetries = 0;
      const MAX_SERVER_CRASH_RETRIES = 1;
      let currentSessionId = options.sessionId ?? null;
      let currentPrompt = options.prompt;
      let currentSkill: { skillName: string; skillKind: AgentSkillKind | null } | null = null;
      let accumulatedProse = "";
      const accumulatedSteers: string[] = [];

      const cancelledResult = (sessionId: string | null, exitCode = 1): HarnessResult => ({
        text: scrub(accumulatedProse.trim()),
        sessionId,
        exitCode,
        timedOut: false,
        cancelled: true,
        usage: totalUsage,
      });
      const isCancelRequested = (): boolean =>
        Boolean(options.signal?.aborted) || Boolean(options.control?.isCancelled());

      // Cancelled before any session work started: do not create a session at all.
      if (isCancelRequested()) {
        return cancelledResult(currentSessionId);
      }

      if (currentSessionId) {
        const exists = await sessionExists(currentSessionId);
        if (!exists) {
          currentSessionId = null;
        }
      }
      if (!currentSessionId) {
        // Not tied to the abort signal on purpose: if the request were aborted mid-flight
        // the server could still create a session whose id we never learn.
        currentSessionId = await createSession();
      }
      options.control?.setSessionId(currentSessionId);
      options.onSessionId?.(currentSessionId);

      const buildResumePrompt = async (
        sessionId: string | null,
        steers: readonly string[],
      ): Promise<string> => {
        if (steers.length > 0) {
          return sessionId
            ? formatSteerContinuationPrompt(steers)
            : buildFallbackContextPrompt(
                this.execCommand,
                options.prompt,
                options.repoDir,
                accumulatedProse,
                accumulatedSteers,
              );
        }
        return sessionId
          ? "Continue from where you left off and finish the task."
          : buildFallbackContextPrompt(
              this.execCommand,
              options.prompt,
              options.repoDir,
              accumulatedProse,
              accumulatedSteers,
            );
      };

      const handleControlInterruption = async (
        sessionId: string | null,
      ): Promise<{
        cancelled: boolean;
        nextPrompt: string;
        nextSkill: { skillName: string; skillKind: AgentSkillKind | null } | null;
      }> => {
        const control = options.control;
        if (!control) return { cancelled: false, nextPrompt: currentPrompt, nextSkill: null };

        if (control.isPauseRequested()) {
          options.onLine("[control] Run paused; waiting for resume…", "system");
          options.onChatEvent?.({
            kind: "system",
            role: "system",
            text: "Run paused; waiting for resume…",
          });
          const waitRes = await control.waitWhilePaused();
          if (waitRes.action === "cancel") {
            return { cancelled: true, nextPrompt: currentPrompt, nextSkill: null };
          }
          const steersAfterPause = control.getLastConsumedSteers();
          const lastSteer = steersAfterPause[steersAfterPause.length - 1];
          if (waitRes.steerMessages.length > 0) {
            accumulatedSteers.push(...waitRes.steerMessages);
            options.onLine(scrub(formatSteerLogSummary(waitRes.steerMessages)), "system");
          } else {
            options.onLine("[control] Resuming run", "system");
            options.onChatEvent?.({
              kind: "system",
              role: "system",
              text: "Resumed run",
            });
          }
          return {
            cancelled: false,
            nextPrompt: await buildResumePrompt(sessionId, waitRes.steerMessages),
            nextSkill: lastSteer?.skillName
              ? { skillName: lastSteer.skillName, skillKind: lastSteer.skillKind ?? "skill" }
              : null,
          };
        }

        const steerItems = control.consumeSteers();
        const steers = steerItems.map((s) => s.message);
        if (steers.length > 0) {
          accumulatedSteers.push(...steers);
          options.onLine(scrub(formatSteerLogSummary(steers)), "system");
          await control.reportState("RUNNING");
          const lastSteer = steerItems[steerItems.length - 1];
          return {
            cancelled: false,
            nextPrompt: await buildResumePrompt(sessionId, steers),
            nextSkill: lastSteer?.skillName
              ? { skillName: lastSteer.skillName, skillKind: lastSteer.skillKind ?? "skill" }
              : null,
          };
        }

        return { cancelled: false, nextPrompt: await buildResumePrompt(sessionId, []), nextSkill: null };
      };

      while (true) {
        if (isCancelRequested()) {
          // The abort may have arrived while the session was being created/resumed,
          // i.e. before any turn could register its own abort handler. Make sure the
          // server-side session is stopped before reporting the cancellation.
          await interruptSession(currentSessionId);
          return cancelledResult(currentSessionId);
        }

        if (options.control?.isPauseRequested() || options.control?.hasPendingSteer()) {
          const ctrlOutcome = await handleControlInterruption(currentSessionId);
          if (ctrlOutcome.cancelled) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: 1,
              timedOut: false,
              cancelled: true,
              usage: totalUsage,
            };
          }
          currentPrompt = ctrlOutcome.nextPrompt;
          currentSkill = ctrlOutcome.nextSkill;
          currentSkill = ctrlOutcome.nextSkill;
        }

        const segSignal = options.control ? options.control.beginSegment(options.signal) : options.signal;
        const segStartMs = Date.now();
        let turnResult: Awaited<ReturnType<typeof runTurn>>;
        try {
          turnResult = await runTurn(
            currentSessionId,
            currentPrompt,
            Math.max(1000, remainingTimeoutMs),
            segSignal,
            currentSkill,
          );
          currentSkill = null;
        } finally {
          options.control?.endSegment();
        }
        remainingTimeoutMs = Math.max(0, remainingTimeoutMs - (Date.now() - segStartMs));

        if (turnResult.text) {
          accumulatedProse = accumulatedProse ? `${accumulatedProse}\n${turnResult.text}` : turnResult.text;
        }

        if (options.control && !turnResult.timedOut && !options.signal?.aborted && !options.control.isCancelled()) {
          await options.control.takePendingInterruption();
        }

        if (options.signal?.aborted || options.control?.isCancelled()) {
          return {
            text: scrub(accumulatedProse.trim()),
            sessionId: currentSessionId,
            exitCode: turnResult.exitCode || 1,
            timedOut: false,
            cancelled: true,
            usage: totalUsage,
          };
        }

        if (
          options.control?.wasSegmentInterrupted() ||
          options.control?.isPauseRequested() ||
          options.control?.hasPendingSteer()
        ) {
          const ctrlOutcome = await handleControlInterruption(currentSessionId);
          if (ctrlOutcome.cancelled) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: 1,
              timedOut: false,
              cancelled: true,
              usage: totalUsage,
            };
          }
          currentPrompt = ctrlOutcome.nextPrompt;
          currentSkill = ctrlOutcome.nextSkill;

          if (remainingTimeoutMs <= 0) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: turnResult.exitCode || 1,
              timedOut: true,
              cancelled: false,
              usage: totalUsage,
            };
          }
          continue;
        }

        if (turnResult.serverFailed && !turnResult.timedOut && serverCrashRetries < MAX_SERVER_CRASH_RETRIES) {
          serverCrashRetries += 1;
          // If server crashed mid-turn, try creating a fresh session once if time remains.
          const freshId = await createSession().catch(() => null);
          if (freshId && freshId !== currentSessionId && remainingTimeoutMs > 5000) {
            currentSessionId = freshId;
            options.control?.setSessionId(currentSessionId);
            options.onSessionId?.(currentSessionId);
            currentPrompt = await buildFallbackContextPrompt(
              this.execCommand,
              options.prompt,
              options.repoDir,
              accumulatedProse,
              accumulatedSteers,
            );
            continue;
          }
        }

        return {
          text: scrub(accumulatedProse.trim() || turnResult.text),
          sessionId: currentSessionId,
          exitCode: turnResult.exitCode,
          timedOut: turnResult.timedOut,
          cancelled: false,
          usage: totalUsage,
        };
      }
    } finally {
      await releaseAgentFile();
    }
  }
}

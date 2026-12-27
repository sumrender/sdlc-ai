import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  redactSecrets,
  type AgentSkillDto,
  type TokenUsage,
} from "@sdlc-ai/shared";
import { buildChildEnv } from "../child-env.js";
import { emptyTokenUsage } from "../control.js";
import { runCommand } from "../shell.js";
import { readSseStream } from "../sse-stream.js";
import { sleep } from "../utils.js";
import { AgentFileLeaseManager } from "./agent-file-leases.js";
import { buildOpenCodeConfig, normalizeModel, splitProviderAndModel } from "./opencode.js";
import { OpenCodeSessionApi } from "./opencode-session-api.js";
import { runOpenCodeTurn, type OpenCodeTurnResult } from "./opencode-turn.js";
import { OutputTail } from "./output-tail.js";
import { discoverRepoSkills, mergeDiscoveredSkills } from "./skills.js";
import {
  asObject,
  asString,
  buildFallbackContextPrompt,
  cancelledHarnessResult,
  collectHarnessSecrets,
  createSecretScrubber,
  handleControlInterruption,
  type CommandRunner,
  type JsonObject,
  type PromptSkill,
} from "./shared.js";
import type {
  AgentHarness,
  HarnessMcpServerEntry,
  HarnessProviderEntry,
  HarnessResult,
  HarnessRunOptions,
} from "./types.js";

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
  private readonly agentFiles = new AgentFileLeaseManager({
    onFileMutated: (repoDir) => this.evictLocationCache(repoDir),
  });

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
    // Always drain both pipes: an unread pipe fills (~64KB) and blocks `opencode serve`.
    const stdoutTail = new OutputTail().attach(child.stdout);
    const stderrTail = new OutputTail().attach(child.stderr);
    const outputSecrets = [this.password, ...(this.configSpec ? [this.configSpec.localApiKey] : [])].filter(
      (v) => v.length > 0,
    );
    const describeExit = (code: number | null, sig: NodeJS.Signals | null): Error => {
      const tail = (stderrTail.text().trim() || stdoutTail.text().trim()).slice(-2000);
      const suffix = tail ? `: ${redactSecrets(tail, outputSecrets)}` : "";
      return new Error(
        `opencode serve exited unexpectedly (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`,
      );
    };

    let exitInfo: { code: number | null; sig: NodeJS.Signals | null } | null = null;
    let spawnErr: Error | null = null;
    child.once("exit", (code, sig) => {
      if (this.child === child) {
        this.child = null;
      }
      exitInfo = { code, sig };
      if (!this.stopping) {
        this.baseUrl = null;
        const err = describeExit(code, sig);
        for (const sub of this.subscribers.values()) {
          sub.onServerCrash?.(err);
        }
      }
    });
    child.once("error", (err) => {
      spawnErr = err;
    });

    // Built lazily so the error carries whatever stderr arrived after the exit event.
    await this.waitForReady(url, (): Error | null => {
      if (spawnErr) return spawnErr;
      const info: { code: number | null; sig: NodeJS.Signals | null } | null = exitInfo;
      return info ? describeExit(info.code, info.sig) : null;
    });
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
      await sleep(150);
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

          await readSseStream(res.body, (data) => this.dispatchSseData(data), {
            signal: ac.signal,
            isStopping: () => this.stopping,
          });
        } catch {
          if (this.stopping || ac.signal.aborted) break;
        }

        if (this.stopping || ac.signal.aborted) break;
        attempt += 1;
        const delayMs = Math.min(5000, 200 * 2 ** Math.min(attempt, 4));
        // Abort-aware so `stop()` does not wait out a pending reconnect backoff.
        await sleep(delayMs, ac.signal);
      }
    })().finally(() => {
      this.sseTask = null;
    });
  }

  private dispatchSseData(rawJson: string): void {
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
    return this.agentFiles.acquire(repoDir, agentName, description, permissionMode, rolePrompt);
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

/** How many times a run may recover from a failed turn by continuing in a fresh session. */
const MAX_SERVER_CRASH_RETRIES = 1;
/** Below this much remaining time a fresh session could not achieve anything, so none is created. */
const MIN_CRASH_RETRY_MS = 5_000;

/**
 * `AgentHarness` backed by a long-lived `opencode serve` process.
 * Multiple concurrent sessions (e.g. parallel `AGENT_REVIEW` reviewers) run
 * concurrently over HTTP + a single multiplexed `/api/event` SSE stream.
 */
export class OpenCodeServerHarness implements AgentHarness {
  private readonly sessions: OpenCodeSessionApi;

  constructor(
    private readonly server: OpenCodeServerManager,
    private readonly execCommand: CommandRunner = runCommand,
  ) {
    this.sessions = new OpenCodeSessionApi(server);
  }

  async run(options: HarnessRunOptions): Promise<HarnessResult> {
    const releaseAgentFile = await this.server.acquireAgentFile(
      options.repoDir,
      options.agentName,
      options.agentDescription,
      options.permissionMode,
      options.agentRolePrompt,
    );
    try {
      return await this.runTurns(options);
    } finally {
      await releaseAgentFile();
    }
  }

  private createSession(options: HarnessRunOptions): Promise<string> {
    return this.sessions.create({
      title: `${options.agentName}:${options.runId.slice(0, 8)}`,
      agentName: options.agentName,
      model: splitProviderAndModel(normalizeModel(options.model)),
      repoDir: options.repoDir,
    });
  }

  /** Resumes the requested session when the server still knows it, otherwise creates one. */
  private async resumeOrCreateSession(options: HarnessRunOptions): Promise<string> {
    if (options.sessionId && (await this.sessions.exists(options.sessionId))) {
      return options.sessionId;
    }
    // Not tied to the abort signal on purpose: if the request were aborted mid-flight
    // the server could still create a session whose id we never learn.
    return this.createSession(options);
  }

  /** Runs turns until the agent finishes, handling pause/steer interruptions and crash recovery between them. */
  private async runTurns(options: HarnessRunOptions): Promise<HarnessResult> {
    const { control } = options;
    const scrubber = createSecretScrubber(collectHarnessSecrets(options));
    const { scrub } = scrubber;
    const totalUsage: TokenUsage = emptyTokenUsage();
    const accumulatedSteers: string[] = [];
    let accumulatedProse = "";
    let remainingTimeoutMs = options.timeoutMs;
    let serverCrashRetries = 0;
    let currentPrompt = options.prompt;
    let currentSkill: PromptSkill | null = null;

    const cancelledResult = (sessionId: string | null, exitCode = 1): HarnessResult =>
      cancelledHarnessResult(scrub(accumulatedProse.trim()), sessionId, totalUsage, exitCode);
    const isCancelRequested = (): boolean =>
      Boolean(options.signal?.aborted) || Boolean(control?.isCancelled());

    // Cancelled before any session work started: do not create a session at all.
    if (isCancelRequested()) {
      return cancelledResult(options.sessionId ?? null);
    }

    let currentSessionId = "";
    const useSession = (sessionId: string): void => {
      currentSessionId = sessionId;
      control?.setSessionId(sessionId);
      options.onSessionId?.(sessionId);
    };
    useSession(await this.resumeOrCreateSession(options));

    /** Waits out a pause / consumes steers and sets up the next prompt. Returns false if the run was cancelled. */
    const applyInterruption = async (): Promise<boolean> => {
      const outcome = await handleControlInterruption({
        control,
        currentPrompt,
        sessionId: currentSessionId,
        execCommand: this.execCommand,
        basePrompt: options.prompt,
        repoDir: options.repoDir,
        accumulatedProse,
        accumulatedSteers,
        scrub,
        onLine: options.onLine,
        onChatEvent: options.onChatEvent,
      });
      if (outcome.cancelled) return false;
      currentPrompt = outcome.nextPrompt;
      currentSkill = outcome.nextSkill;
      return true;
    };

    while (true) {
      if (isCancelRequested()) {
        // The abort may have arrived while the session was being created/resumed,
        // i.e. before any turn could register its own abort handler. Make sure the
        // server-side session is stopped before reporting the cancellation.
        await this.sessions.interrupt(currentSessionId);
        return cancelledResult(currentSessionId);
      }

      if (control?.isPauseRequested() || control?.hasPendingSteer()) {
        if (!(await applyInterruption())) return cancelledResult(currentSessionId);
      }

      const segSignal = control ? control.beginSegment(options.signal) : options.signal;
      const segStartMs = Date.now();
      let turnResult: OpenCodeTurnResult;
      try {
        turnResult = await runOpenCodeTurn({
          server: this.server,
          sessions: this.sessions,
          sessionId: currentSessionId,
          prompt: currentPrompt,
          skill: currentSkill,
          timeoutMs: Math.max(1000, remainingTimeoutMs),
          signal: segSignal,
          run: options,
          scrubber,
          totalUsage,
        });
        currentSkill = null;
      } finally {
        control?.endSegment();
      }
      remainingTimeoutMs = Math.max(0, remainingTimeoutMs - (Date.now() - segStartMs));

      if (turnResult.text) {
        accumulatedProse = accumulatedProse ? `${accumulatedProse}\n${turnResult.text}` : turnResult.text;
      }

      if (control && !turnResult.timedOut && !isCancelRequested()) {
        await control.takePendingInterruption();
      }

      if (isCancelRequested()) {
        return cancelledResult(currentSessionId, turnResult.exitCode || 1);
      }

      if (control?.wasSegmentInterrupted() || control?.isPauseRequested() || control?.hasPendingSteer()) {
        if (!(await applyInterruption())) return cancelledResult(currentSessionId);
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

      if (
        turnResult.serverFailed &&
        !turnResult.timedOut &&
        serverCrashRetries < MAX_SERVER_CRASH_RETRIES &&
        remainingTimeoutMs > MIN_CRASH_RETRY_MS
      ) {
        serverCrashRetries += 1;
        const freshId = await this.createSession(options).catch(() => null);
        if (freshId && freshId !== currentSessionId) {
          useSession(freshId);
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
  }
}

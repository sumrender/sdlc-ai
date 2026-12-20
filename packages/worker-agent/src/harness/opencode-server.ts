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
} from "@sdlc-ai/shared";
import { buildChildEnv } from "../child-env.js";
import { emptyTokenUsage, type QueuedSteer } from "../control.js";
import { runCommand } from "../shell.js";
import { readSseStream } from "../sse-stream.js";
import { sleep } from "../utils.js";
import { AgentFileLeaseManager } from "./agent-file-leases.js";
import { OpenCodeEventTranslator } from "./event-translator.js";
import { buildOpenCodeConfig, normalizeModel, splitProviderAndModel } from "./opencode.js";
import { OutputTail } from "./output-tail.js";
import { discoverRepoSkills, mergeDiscoveredSkills } from "./skills.js";
import {
  asNonNegInt,
  asObject,
  asString,
  buildFallbackContextPrompt,
  cancelledHarnessResult,
  collectHarnessSecrets,
  createSecretScrubber,
  formatSteerLogSummary,
  handleControlInterruption,
  recordStepUsage,
  type CommandRunner,
  type JsonObject,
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

    const scrubber = createSecretScrubber(collectHarnessSecrets(options));
    const { scrub } = scrubber;

    const totalUsage: TokenUsage = emptyTokenUsage();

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
          translator.flush();
          const streamedText = translator.getStreamedText();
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
            if (!translator.hasCompletedText()) {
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
              recordStepUsage(totalUsage, {
                inputTokens: asNonNegInt(t.input),
                outputTokens: asNonNegInt(t.output),
                reasoningTokens: asNonNegInt(t.reasoning),
                cacheReadTokens: asNonNegInt(t.cache?.read),
                cacheWriteTokens: asNonNegInt(t.cache?.write),
                costUsd: typeof info.data.cost === "number" ? info.data.cost : null,
              }, options.control);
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

        const translator = new OpenCodeEventTranslator({
          repoDir: options.repoDir,
          scrubber,
          onLine: options.onLine,
          onChatEvent: options.onChatEvent,
          onStepUsage: (usage) => recordStepUsage(totalUsage, usage, options.control),
          onPermissionAsked: (reqId) => {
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
          },
          onExecutionSucceeded: () => finish(0),
          onExecutionInterrupted: () => {
            cancelled = true;
            finish(1);
          },
          onExecutionFailed: () => {
            serverFailed = true;
            finish(1);
          },
        });

        unsubscribe = this.server.subscribeSession(sessionId, {
          onEvent: (event) => {
            if (settled) return;
            translator.handleEvent(event);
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

      const cancelledResult = (sessionId: string | null, exitCode = 1): HarnessResult =>
        cancelledHarnessResult(scrub(accumulatedProse.trim()), sessionId, totalUsage, exitCode);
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

      const interrupt = async (
        sessionId: string | null,
      ): Promise<{
        cancelled: boolean;
        nextPrompt: string;
        nextSkill: { skillName: string; skillKind: AgentSkillKind | null } | null;
      }> =>
        handleControlInterruption({
          control: options.control,
          currentPrompt,
          sessionId,
          execCommand: this.execCommand,
          basePrompt: options.prompt,
          repoDir: options.repoDir,
          accumulatedProse,
          accumulatedSteers,
          scrub,
          onLine: options.onLine,
          onChatEvent: options.onChatEvent,
        });

      while (true) {
        if (isCancelRequested()) {
          // The abort may have arrived while the session was being created/resumed,
          // i.e. before any turn could register its own abort handler. Make sure the
          // server-side session is stopped before reporting the cancellation.
          await interruptSession(currentSessionId);
          return cancelledResult(currentSessionId);
        }

        if (options.control?.isPauseRequested() || options.control?.hasPendingSteer()) {
          const ctrlOutcome = await interrupt(currentSessionId);
          if (ctrlOutcome.cancelled) {
            return cancelledResult(currentSessionId);
          }
          currentPrompt = ctrlOutcome.nextPrompt;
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
          return cancelledResult(currentSessionId, turnResult.exitCode || 1);
        }

        if (
          options.control?.wasSegmentInterrupted() ||
          options.control?.isPauseRequested() ||
          options.control?.hasPendingSteer()
        ) {
          const ctrlOutcome = await interrupt(currentSessionId);
          if (ctrlOutcome.cancelled) {
            return cancelledResult(currentSessionId);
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

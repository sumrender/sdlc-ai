import type { RunSpec, WorkerCompletePayload } from "@sdlc-ai/shared";
import { ChatBatcher, LogBatcher } from "../client.js";
import { RunControlMonitor } from "../control.js";
import type { AgentHarness } from "../harness/types.js";
import type { LocalProxy } from "../local-proxy.js";
import { resolveStageMcpServers, type StageContext, type StageOutcome } from "../stages/common.js";
import type { TokenRefresher } from "../token-refresher.js";

export interface RunSessionOptions {
  spec: RunSpec;
  runToken: string;
  controller: AbortController;
  startedAt: number;
  harness: AgentHarness;
  localProxy: LocalProxy;
  tokenRefresher: TokenRefresher;
  fetchImpl: typeof globalThis.fetch;
}

function resolveMcpStage(spec: RunSpec): Parameters<typeof resolveStageMcpServers>[1] | null {
  if (spec.runKind === "TEST_WRITER") return "TEST_WRITER";
  switch (spec.stageKind) {
    case "PLANNING":
    case "DEVELOPMENT":
    case "AGENT_REVIEW":
      return spec.stageKind;
    default:
      return null;
  }
}

/**
 * Everything bound to one run's identity while it executes: log/chat streaming,
 * the control channel, its local-proxy registration, and the run token they all
 * share, which is refreshed in the background until `stop()`.
 */
export class RunSession {
  readonly spec: RunSpec;
  readonly batcher: LogBatcher;
  readonly control: RunControlMonitor;
  private readonly chatBatcher: ChatBatcher | null;
  private readonly harness: AgentHarness;
  private readonly controller: AbortController;
  private readonly startedAt: number;
  private readonly localProxy: LocalProxy;
  private readonly stopTokenRefresh: () => void;
  private currentRunToken: string;

  constructor(options: RunSessionOptions) {
    const { spec, runToken, controller, harness, localProxy, fetchImpl } = options;
    this.spec = spec;
    this.controller = controller;
    this.startedAt = options.startedAt;
    this.localProxy = localProxy;
    this.currentRunToken = runToken;

    const secrets = Object.values(spec.resolvedSecrets);
    this.batcher = new LogBatcher({ runId: spec.runId, logUrl: spec.logUrl, runToken, secrets, fetchImpl });
    this.chatBatcher = spec.chatUrl
      ? new ChatBatcher({ runId: spec.runId, chatUrl: spec.chatUrl, runToken, secrets, fetchImpl })
      : null;
    this.control = new RunControlMonitor({
      runId: spec.runId,
      controlUrl: spec.controlUrl,
      stateUrl: spec.stateUrl,
      runToken,
      outerController: controller,
      log: this.batcher.log,
      activePollMs: 10_000,
    });

    const mcpStage = resolveMcpStage(spec);
    localProxy.registerRun({
      runId: spec.runId,
      stageKind: spec.stageKind,
      runToken,
      allowedMcpServers: new Set(mcpStage ? resolveStageMcpServers(spec, mcpStage).map((s) => s.id) : []),
      usesLlm: mcpStage !== null && spec.runKind !== "PREVIEW" && spec.runKind !== "STANDALONE_E2E",
    });
    // Every OpenCode session this run opens is bound to it, so the local proxy can
    // send that session's LLM/MCP traffic upstream with this run's token even when
    // other runs are active in the sandbox.
    this.harness = {
      run: (runOptions) =>
        harness.run({
          ...runOptions,
          onSessionId: (sessionId) => {
            localProxy.bindSession(spec.runId, sessionId);
            runOptions.onSessionId?.(sessionId);
          },
        }),
    };

    this.stopTokenRefresh = options.tokenRefresher.startRunRefresh(spec.runId, (freshToken) => {
      this.currentRunToken = freshToken;
      localProxy.updateRunToken(spec.runId, freshToken);
      this.batcher.updateRunToken(freshToken);
      this.chatBatcher?.updateRunToken(freshToken);
      this.control.updateRunToken(freshToken);
    });
  }

  /** The latest run token; read it at the point of use, since it is refreshed while the run executes. */
  get runToken(): string {
    return this.currentRunToken;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  isCancelled(): boolean {
    return this.controller.signal.aborted || this.control.isCancelled();
  }

  stageContext(repoDir: string): StageContext {
    return {
      spec: this.spec,
      runToken: this.currentRunToken,
      repoDir,
      harness: this.harness,
      log: this.batcher.log,
      onChatEvent: this.chatBatcher?.onChatEvent,
      signal: this.controller.signal,
      control: this.control,
    };
  }

  /** Detaches the run from token refresh, control polling and the local proxy. */
  stop(): void {
    this.stopTokenRefresh();
    this.control.stop();
    this.localProxy.unregisterRun(this.spec.runId);
  }

  /**
   * Drains chat and logs concurrently, each bounded by its drain window, so an
   * unreachable control plane cannot delay the completion by more than one window.
   */
  async closeStreams(options?: { drainTimeoutMs?: number }): Promise<void> {
    await Promise.all([this.chatBatcher?.close(options), this.batcher.close(options)]);
  }

  buildCompletionPayload(outcome: StageOutcome): WorkerCompletePayload {
    const monitorUsage = this.control.getTotalUsage();
    const hasMonitorUsage =
      monitorUsage.inputTokens > 0 ||
      monitorUsage.outputTokens > 0 ||
      monitorUsage.reasoningTokens > 0 ||
      monitorUsage.cacheReadTokens > 0 ||
      monitorUsage.cacheWriteTokens > 0 ||
      monitorUsage.costUsd !== null;

    return {
      runId: this.spec.runId,
      status: outcome.status,
      exitCode: outcome.exitCode,
      error: outcome.error ? this.batcher.redact(outcome.error) : null,
      opencodeSessionId: outcome.opencodeSessionId ?? this.control.getSessionId() ?? null,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      planner: outcome.planner ?? null,
      review: outcome.review ?? null,
      testSummary: outcome.testSummary ?? null,
      commandResults: outcome.commandResults ?? [],
      commitSha: outcome.commitSha ?? null,
      changedFiles: outcome.changedFiles ?? [],
      artifacts: outcome.artifacts ?? [],
      usage: outcome.usage ?? (hasMonitorUsage ? monitorUsage : null),
    };
  }
}

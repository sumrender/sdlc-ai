import type { TokenUsage } from "@sdlc-ai/shared";
import type { HarnessMcpServerEntry } from "../harness/types.js";
import { mergeTokenUsage, resolveStageUsage, type StageContext } from "./common.js";

export interface RunStructuredJsonAgentOptions<T> {
  ctx: StageContext;
  /** Human-readable label for timeout/cancel/exit errors (e.g. "Planner" or 'Reviewer "security"'). */
  label: string;
  agentName: string;
  agentDescription: string;
  agentRolePrompt: string;
  model: string;
  prompt: string;
  reaskPrompt: string;
  reaskLogMessage: string;
  mcpServers: readonly HarnessMcpServerEntry[];
  timeoutMs: number;
  parse: (text: string) => T | null;
}

export type StructuredJsonAgentResult<T> =
  | {
      ok: true;
      data: T | null;
      sessionId: string | null;
      exitCode: number;
      usage: TokenUsage | null;
    }
  | {
      ok: false;
      status: "TIMED_OUT" | "CANCELLED" | "FAILED";
      exitCode: number;
      error: string;
      sessionId: string | null;
      usage: TokenUsage | null;
    };

/**
 * Runs a read-only agent turn that must end with a structured JSON block,
 * checks timeout/cancel/exit status, and performs one follow-up re-ask turn if
 * the initial response failed to parse. Always resolves stage usage via
 * `resolveStageUsage(control, totalUsage)` on both success and failure paths.
 */
export async function runStructuredJsonAgent<T>(
  options: RunStructuredJsonAgentOptions<T>,
): Promise<StructuredJsonAgentResult<T>> {
  const {
    ctx,
    label,
    agentName,
    agentDescription,
    agentRolePrompt,
    model,
    prompt,
    reaskPrompt,
    reaskLogMessage,
    mcpServers,
    timeoutMs,
    parse,
  } = options;
  const { spec, runToken, repoDir, harness, log, onChatEvent, signal, control } = ctx;

  const baseRunOptions = {
    runId: spec.runId,
    repoDir,
    agentName,
    agentDescription,
    agentRolePrompt,
    permissionMode: "read-only" as const,
    model,
    llmProxyUrl: spec.llmProxyUrl,
    mcpProxyUrl: spec.mcpProxyUrl,
    mcpServers: [...mcpServers],
    runToken,
    providers: spec.config.agent.providers,
    timeoutMs,
    secrets: Object.values(spec.resolvedSecrets),
    signal,
    control,
    onLine: log,
    onChatEvent,
  };

  let result = await harness.run({
    ...baseRunOptions,
    prompt,
  });

  let totalUsage = result.usage ?? null;

  if (result.timedOut) {
    return {
      ok: false,
      status: "TIMED_OUT",
      exitCode: result.exitCode,
      error: `${label} timed out`,
      sessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.cancelled || signal.aborted || control?.isCancelled()) {
    return {
      ok: false,
      status: "CANCELLED",
      exitCode: result.exitCode || 1,
      error: control?.getCancelReason() ?? `${label} cancelled`,
      sessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      status: "FAILED",
      exitCode: result.exitCode,
      error: `${label} exited with code ${result.exitCode}`,
      sessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }

  let data = parse(result.text);
  if (data === null) {
    log(reaskLogMessage, "system");
    result = await harness.run({
      ...baseRunOptions,
      prompt: reaskPrompt,
      sessionId: result.sessionId,
    });
    totalUsage = mergeTokenUsage(totalUsage, result.usage);

    if (result.timedOut) {
      return {
        ok: false,
        status: "TIMED_OUT",
        exitCode: result.exitCode,
        error: `${label} timed out`,
        sessionId: result.sessionId,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    if (result.cancelled || signal.aborted || control?.isCancelled()) {
      return {
        ok: false,
        status: "CANCELLED",
        exitCode: result.exitCode || 1,
        error: control?.getCancelReason() ?? `${label} cancelled`,
        sessionId: result.sessionId,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    data = parse(result.text);
  }

  return {
    ok: true,
    data,
    sessionId: result.sessionId,
    exitCode: result.exitCode,
    usage: resolveStageUsage(control, totalUsage),
  };
}

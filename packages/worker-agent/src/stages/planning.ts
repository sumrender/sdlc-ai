import { PlannerOutputSchema, type PlannerOutput } from "@sdlc-ai/shared";
import { loadContextText } from "../context.js";
import { extractJsonBlock } from "../harness/opencode.js";
import {
  formatMcpToolsPromptHint,
  mergeTokenUsage,
  resolveStageMcpServers,
  resolveStageUsage,
  type StageContext,
  type StageOutcome,
} from "./common.js";

const PLANNER_ROLE_PROMPT = `
You are the Planner in an automated software delivery pipeline. You receive a Task for this repository and produce an implementation Plan that a separate Developer agent will execute.
You are strictly read-only: never modify files. Explore the repository with the read-only commands you are permitted.

Rules:
- Read the repository's own agent guidelines (AGENTS.md or similar) if present and respect them in the plan.
- The plan must name the files to change and the concrete changes, in order, including how to verify.
- You may ask the human operator at most ONE clarifying question, and only when the task is genuinely ambiguous in a way that changes the implementation. Prefer proposing fixed options. If a question is not necessary, set it to null.
- Never call an interactive \`question\` tool (this run is headless); return any clarifying question ONLY in the final fenced JSON block below.
- If you ask a question, the plan may be null; you will be resumed with the answer.
- Your final message MUST end with a fenced JSON block of this exact shape and nothing after it:

\`\`\`json
{ "plan": string | null, "question": { "text": string, "options": string[] | null } | null }
\`\`\`
`;

const REASK_PROMPT =
  "Your previous message did not end with a valid fenced JSON block. Reply with ONLY the fenced JSON block of shape " +
  '{ "plan": string | null, "question": { "text": string, "options": string[] | null } | null } and nothing else.';

function parsePlannerOutput(text: string): PlannerOutput | null {
  const json = extractJsonBlock(text);
  if (json === null) return null;
  const parsed = PlannerOutputSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function runPlanningStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, harness, log, onChatEvent, signal, control } = ctx;
  const contextText = await loadContextText(repoDir, spec.config.contextFiles, spec.config.components);
  const mcpServers = resolveStageMcpServers(spec, "PLANNING");
  const mcpHint = formatMcpToolsPromptHint(mcpServers);
  const basePrompt = spec.agentPrompt ?? "";
  const fullPrompt = [basePrompt, contextText, mcpHint].filter((s) => Boolean(s && s.trim().length > 0)).join("\n\n");

  const model = spec.model ?? spec.config.agent.models.fast;
  const timeoutMs = (spec.timeoutSec ?? spec.config.agent.timeoutMin.planning * 60) * 1000;

  let result = await harness.run({
    runId: spec.runId,
    repoDir,
    agentName: "sdlc-planner",
    agentDescription: "SDLC planner (read-only)",
    agentRolePrompt: PLANNER_ROLE_PROMPT,
    permissionMode: "read-only",
    model,
    prompt: fullPrompt,
    llmProxyUrl: spec.llmProxyUrl,
    mcpProxyUrl: spec.mcpProxyUrl,
    mcpServers,
    runToken,
    providers: spec.config.agent.providers,
    timeoutMs,
    secrets: Object.values(spec.resolvedSecrets),
    signal,
    control,
    onLine: log,
    onChatEvent,
  });

  let totalUsage = result.usage ?? null;

  if (result.timedOut) {
    return {
      status: "TIMED_OUT",
      exitCode: result.exitCode,
      error: "Planner timed out",
      opencodeSessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.cancelled || signal.aborted || control?.isCancelled()) {
    return {
      status: "CANCELLED",
      exitCode: result.exitCode || 1,
      error: control?.getCancelReason() ?? "Planner cancelled",
      opencodeSessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.exitCode !== 0) {
    return {
      status: "FAILED",
      exitCode: result.exitCode,
      error: `Planner exited with code ${result.exitCode}`,
      opencodeSessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }

  let output = parsePlannerOutput(result.text);
  if (!output) {
    log("Planner output was not a valid JSON block; asking once more", "system");
    result = await harness.run({
      runId: spec.runId,
      repoDir,
      agentName: "sdlc-planner",
      agentDescription: "SDLC planner (read-only)",
      agentRolePrompt: PLANNER_ROLE_PROMPT,
      permissionMode: "read-only",
      model,
      prompt: REASK_PROMPT,
      llmProxyUrl: spec.llmProxyUrl,
      mcpProxyUrl: spec.mcpProxyUrl,
      mcpServers,
      runToken,
      providers: spec.config.agent.providers,
      sessionId: result.sessionId,
      timeoutMs,
      secrets: Object.values(spec.resolvedSecrets),
      signal,
      control,
      onLine: log,
      onChatEvent,
    });
    totalUsage = mergeTokenUsage(totalUsage, result.usage);
    if (result.timedOut) {
      return {
        status: "TIMED_OUT",
        exitCode: result.exitCode,
        error: "Planner timed out",
        opencodeSessionId: result.sessionId,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    if (result.cancelled || signal.aborted || control?.isCancelled()) {
      return {
        status: "CANCELLED",
        exitCode: result.exitCode || 1,
        error: control?.getCancelReason() ?? "Planner cancelled",
        opencodeSessionId: result.sessionId,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    output = parsePlannerOutput(result.text);
  }

  if (!output) {
    return {
      status: "FAILED",
      exitCode: result.exitCode || 1,
      error: "Planner did not return a valid JSON block",
      opencodeSessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }

  const hasPlan = Boolean(output.plan && output.plan.trim().length > 0);
  const hasQuestion = Boolean(output.question && output.question.text.trim().length > 0);
  if (!hasPlan && !hasQuestion) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "Planner returned neither a plan nor a question",
      opencodeSessionId: result.sessionId,
      usage: resolveStageUsage(control, totalUsage),
    };
  }

  return {
    status: "COMPLETED",
    exitCode: 0,
    error: null,
    opencodeSessionId: result.sessionId,
    planner: output,
    usage: control?.getTotalUsage() ?? totalUsage,
  };
}

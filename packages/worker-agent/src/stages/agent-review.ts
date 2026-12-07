import { affectedComponents, ReviewOutputSchema, type ReviewOutput } from "@sdlc-ai/shared";
import { loadContextText } from "../context.js";
import { getChangedFiles, getDiff } from "../git.js";
import { extractJsonBlock } from "../harness/opencode.js";
import {
  formatMcpToolsPromptHint,
  mergeTokenUsage,
  resolveStageMcpServers,
  resolveStageUsage,
  type StageContext,
  type StageOutcome,
} from "./common.js";

const REASK_PROMPT =
  "Your previous message did not end with a valid fenced JSON block. Reply with ONLY the fenced JSON block of shape " +
  '{ "verdict": "PASS" | "REJECT", "findings": [ { "severity": "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO", "message": string, "file"?: string, "line"?: number } ] } and nothing else.';

function buildReviewerRolePrompt(reviewerName: string, checklist: readonly string[]): string {
  const checklistText = checklist.map((item) => `- ${item}`).join("\n");
  return `
You are the ${reviewerName} reviewer in an automated software delivery pipeline. You review a branch diff against the default branch.
You operate in a strict static-inspection read-only sandbox:
- NEVER modify files or ask to modify files.
- You MAY use OpenCode file tools (\`read\`, \`glob\`, \`grep\`) and read-only git/file inspection commands: \`git status\`, \`git log\`, \`git diff\`, \`git show\`, \`git blame\`, \`git ls-files\`, \`git branch --show-current/--list/-a/-r/-v\`, \`git rev-parse\`, \`git merge-base\`, \`git shortlog\`, \`git tag -l/--list\`, \`git describe\`, \`ls\`, \`cat\`, \`head\`, \`tail\`, \`wc\`, \`find\`, \`grep\`, \`rg\`, \`tree\`, \`file\`, \`stat\`, and \`pwd\`.
- Do NOT attempt to run builds, typecheckers, linters, package managers, or test suites (\`npm\`, \`pnpm\`, \`yarn\`, \`npx\`, \`dotnet\`, \`tsc\`, \`vitest\`, \`playwright\`, \`cargo\`, \`go\`, \`pytest\`, etc. are intentionally blocked in the review sandbox).
- If a "Completed Pipeline Verification" section is present in the prompt, treat those check and verification results as authoritative evidence of what passed or failed on this branch. Never file findings or caveats complaining that you could not execute builds or tests.

Checklist:
${checklistText}

Be concrete. Every finding must reference the file (and line when possible) and explain the concrete risk. Do not pad with generic advice.
Your final message MUST end with a fenced JSON block of this exact shape and nothing after it:

\`\`\`json
{ "verdict": "PASS" | "REJECT", "findings": [ { "severity": "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO", "message": string, "file"?: string, "line"?: number } ] }
\`\`\`
`;
}

function parseReviewOutput(text: string): ReviewOutput | null {
  const json = extractJsonBlock(text);
  if (json === null) return null;
  const parsed = ReviewOutputSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function runAgentReviewStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, harness, log, onChatEvent, signal, control } = ctx;
  const reviewer = spec.config.reviewers.find((r) => r.id === spec.reviewerId);
  if (!reviewer) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: `Reviewer "${spec.reviewerId ?? ""}" not found in config`,
    };
  }

  const changedFiles = await getChangedFiles(spec.repo.defaultBranch, repoDir);
  const diff = await getDiff(spec.repo.defaultBranch, repoDir);
  const affected = affectedComponents(spec.config, changedFiles);
  const contextText = await loadContextText(repoDir, spec.config.contextFiles, affected);

  const mcpServers = resolveStageMcpServers(spec, "AGENT_REVIEW");
  const mcpHint = formatMcpToolsPromptHint(mcpServers);
  const sections: string[] = [spec.agentPrompt ?? ""];
  if (contextText) sections.push(contextText);
  if (mcpHint) sections.push(mcpHint);
  sections.push(`## Branch Diff (${spec.repo.defaultBranch}...HEAD)\n\n\`\`\`diff\n${diff || "(empty diff)"}\n\`\`\``);
  const fullPrompt = sections.filter((s) => s.trim().length > 0).join("\n\n");

  const model = spec.model ?? spec.config.agent.models.fast;
  const timeoutMs = (spec.timeoutSec ?? spec.config.agent.timeoutMin.review * 60) * 1000;
  const rolePrompt = buildReviewerRolePrompt(reviewer.name, reviewer.checklist);
  const agentName = `sdlc-reviewer-${reviewer.id}`;

  let result = await harness.run({
    runId: spec.runId,
    repoDir,
    agentName,
    agentDescription: `SDLC ${reviewer.name} (read-only)`,
    agentRolePrompt: rolePrompt,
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
      error: `Reviewer "${reviewer.id}" timed out`,
      opencodeSessionId: result.sessionId,
      changedFiles,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.cancelled || signal.aborted || control?.isCancelled()) {
    return {
      status: "CANCELLED",
      exitCode: result.exitCode || 1,
      error: control?.getCancelReason() ?? `Reviewer "${reviewer.id}" cancelled`,
      opencodeSessionId: result.sessionId,
      changedFiles,
      usage: resolveStageUsage(control, totalUsage),
    };
  }
  if (result.exitCode !== 0) {
    return {
      status: "FAILED",
      exitCode: result.exitCode,
      error: `Reviewer "${reviewer.id}" exited with code ${result.exitCode}`,
      opencodeSessionId: result.sessionId,
      changedFiles,
      usage: resolveStageUsage(control, totalUsage),
    };
  }

  let review = parseReviewOutput(result.text);
  if (!review) {
    log("Reviewer output was not a valid JSON block; asking once more", "system");
    result = await harness.run({
      runId: spec.runId,
      repoDir,
      agentName,
      agentDescription: `SDLC ${reviewer.name} (read-only)`,
      agentRolePrompt: rolePrompt,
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
        error: `Reviewer "${reviewer.id}" timed out`,
        opencodeSessionId: result.sessionId,
        changedFiles,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    if (result.cancelled || signal.aborted || control?.isCancelled()) {
      return {
        status: "CANCELLED",
        exitCode: result.exitCode || 1,
        error: control?.getCancelReason() ?? `Reviewer "${reviewer.id}" cancelled`,
        opencodeSessionId: result.sessionId,
        changedFiles,
        usage: resolveStageUsage(control, totalUsage),
      };
    }
    review = parseReviewOutput(result.text);
  }

  if (!review) {
    log("Recording REJECT with CRITICAL finding: reviewer output invalid", "system");
    review = {
      verdict: "REJECT",
      findings: [{ severity: "CRITICAL", message: "reviewer output invalid" }],
    };
  }

  return {
    status: "COMPLETED",
    exitCode: 0,
    error: null,
    opencodeSessionId: result.sessionId,
    review,
    changedFiles,
    usage: control?.getTotalUsage() ?? totalUsage,
  };
}

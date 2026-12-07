import fs from "node:fs";
import path from "node:path";
import { loadContextText } from "../context.js";
import { withEnvFiles } from "../env-files.js";
import { commitAndPush, getChangedFiles } from "../git.js";
import { runCommand } from "../shell.js";
import {
  collectEnvFiles,
  formatMcpToolsPromptHint,
  resolveComponentsWithDeps,
  resolveStageMcpServers,
  resolveStageUsage,
  type StageContext,
  type StageOutcome,
} from "./common.js";

const TEST_WRITER_ROLE_PROMPT = `
You are the E2E test writer in an automated software delivery pipeline. You add exactly one focused end-to-end spec covering the Task's change.

Rules:
- Read and follow the repository's own agent guidelines (AGENTS.md or similar) if present.
- Write a single new spec file under the component's configured test directory (or extend the closest existing spec only if the conventions require it).
- Keep the test deterministic: unique test titles, no sleeps, no external network beyond the repo's own harness.
- Do NOT commit, push, or change git configuration. The control plane commits and pushes for you.
- Do NOT touch anything under .opencode/.
- End with a line: SPEC_PATH: <relative path of the spec you wrote>.
`;

const SPEC_PATH_SUFFIX = /\.(?:spec|e2e)\.[a-z]+$/i;

export function detectSpecPath(text: string): string | null {
  const match = text.match(/SPEC_PATH:\s*([^\s`'"]+\.spec\.[a-z]+|[^\s`'"]+\.e2e\.[a-z]+)/i);
  return match?.[1] ? match[1].trim() : null;
}

async function detectNewestSpecInRepo(repoDir: string, testDir: string): Promise<string | null> {
  const res = await runCommand(
    "git",
    ["status", "--porcelain=v1", "-z", "--", testDir],
    { cwd: repoDir },
  );
  if (res.exitCode !== 0) return null;
  for (const entry of res.stdout.split("\0")) {
    if (/^[A-Z?! ]{2} /.test(entry)) {
      const candidate = entry.slice(3).trim();
      if (SPEC_PATH_SUFFIX.test(candidate)) return candidate;
    }
  }
  return null;
}

function normalizeSpecPath(
  repoDir: string,
  candidate: string | null,
  bases: readonly string[],
): string | null {
  if (!candidate) return null;
  const cleaned = candidate.replace(/^\.\//, "");
  if (fs.existsSync(path.join(repoDir, cleaned))) {
    return cleaned;
  }
  for (const base of bases) {
    const trimmedBase = base.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!trimmedBase || trimmedBase === ".") continue;
    const nested = `${trimmedBase}/${cleaned}`;
    if (fs.existsSync(path.join(repoDir, nested))) {
      return nested;
    }
  }
  return cleaned;
}

export async function runTestWriterStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, harness, log, onChatEvent, signal, control } = ctx;
  const branchName = spec.repo.branchName;
  if (!branchName) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "TEST_WRITER stage requires repo.branchName",
    };
  }

  const comp = spec.config.components.find((c) => c.id === spec.verifyComponentId);
  if (!comp || !comp.verify) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: `Component "${spec.verifyComponentId ?? ""}" or its verify config was not found`,
    };
  }

  const testDir = comp.verify.coverage?.testDir ?? comp.dir ?? ".";
  const targetComponents = resolveComponentsWithDeps(spec.config, [comp.id]);
  const envFiles = collectEnvFiles(targetComponents);
  const model = spec.model ?? spec.config.agent.models.developer;
  const timeoutMs = (spec.timeoutSec ?? spec.config.agent.timeoutMin.testWriter * 60) * 1000;

  let createdEnvPaths: readonly string[] = [];
  const mcpServers = resolveStageMcpServers(spec, "TEST_WRITER");
  const mcpHint = formatMcpToolsPromptHint(mcpServers);
  const runRes = await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async (envPaths) => {
    createdEnvPaths = envPaths;
    const contextText = await loadContextText(repoDir, spec.config.contextFiles, targetComponents);
    const basePrompt = spec.agentPrompt ?? "";
    const fullPrompt = [basePrompt, contextText, mcpHint].filter((s) => Boolean(s && s.trim().length > 0)).join("\n\n");

    return harness.run({
      runId: spec.runId,
      repoDir,
      agentName: "sdlc-test-writer",
      agentDescription: "SDLC E2E test writer (full access, no git commit/push)",
      agentRolePrompt: TEST_WRITER_ROLE_PROMPT,
      permissionMode: "full",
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
  });

  const finalUsage = resolveStageUsage(control, runRes.usage ?? null);

  if (runRes.timedOut) {
    return {
      status: "TIMED_OUT",
      exitCode: runRes.exitCode,
      error: "Test writer timed out",
      opencodeSessionId: runRes.sessionId,
      usage: finalUsage,
    };
  }
  if (runRes.cancelled || signal.aborted || control?.isCancelled()) {
    return {
      status: "CANCELLED",
      exitCode: runRes.exitCode || 1,
      error: control?.getCancelReason() ?? "Test writer cancelled",
      opencodeSessionId: runRes.sessionId,
      usage: finalUsage,
    };
  }
  if (runRes.exitCode !== 0) {
    return {
      status: "FAILED",
      exitCode: runRes.exitCode,
      error: `Test writer exited with code ${runRes.exitCode}`,
      opencodeSessionId: runRes.sessionId,
      usage: finalUsage,
    };
  }

  const detected = detectSpecPath(runRes.text) ?? (await detectNewestSpecInRepo(repoDir, testDir));
  const specPath = normalizeSpecPath(repoDir, detected, [testDir, comp.dir]);

  const pushRes = await commitAndPush({
    branchName,
    message: `Add verification test for: ${spec.task.title}`,
    cwd: repoDir,
    gitProxyUrl: spec.gitProxyUrl,
    runToken,
    envFilePaths: createdEnvPaths,
    knownSecrets: Object.values(spec.resolvedSecrets),
    paths: specPath ? [specPath] : undefined,
    signal,
  });

  if (pushRes.noChanges && !specPath) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "Test writer produced no spec to commit",
      opencodeSessionId: runRes.sessionId,
      usage: finalUsage,
    };
  }

  const changedFiles = await getChangedFiles(spec.repo.defaultBranch, repoDir);
  return {
    status: "COMPLETED",
    exitCode: 0,
    error: null,
    opencodeSessionId: runRes.sessionId,
    commitSha: pushRes.headSha,
    changedFiles,
    usage: finalUsage,
    testSummary: {
      passed: null,
      failed: null,
      skipped: null,
      summaryMarkdown: specPath
        ? `Generated verification spec: \`${specPath}\``
        : "Verification spec written",
      coverageChecked: true,
      generatedSpecPath: specPath,
    },
  };
}

import { affectedComponents, type TokenUsage, type WorkerCommandResult } from "@sdlc-ai/shared";
import { loadContextText } from "../context.js";
import { withEnvFiles } from "../env-files.js";
import { commitAndPush, getChangedFiles } from "../git.js";
import {
  collectEnvFiles,
  formatMcpToolsPromptHint,
  mergeTokenUsage,
  resolveComponentsWithDeps,
  resolveStageMcpServers,
  resolveStageUsage,
  runCommandList,
  waitIfPausedBetweenSteps,
  type StageContext,
  type StageOutcome,
} from "./common.js";

const DEVELOPER_ROLE_PROMPT = `
You are the Developer in an automated software delivery pipeline. You implement the Task by following the Plan in this repository's working tree.

Rules:
- Read and follow the repository's own agent guidelines (AGENTS.md or similar) if present.
- Do NOT commit, push, or change git configuration. The control plane commits and pushes for you.
- Do NOT touch anything under .opencode/.
- Run the Checks you are given before you finish, and make them pass.
- When done, summarize what you changed and why in plain prose.
`;

interface DevTurnFailure {
  ok: false;
  status: "TIMED_OUT" | "CANCELLED" | "FAILED";
  exitCode: number;
  error: string;
}

export async function runDevelopmentStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, harness, log, onChatEvent, signal, control } = ctx;
  const branchName = spec.repo.branchName;
  if (!branchName) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "DEVELOPMENT stage requires repo.branchName",
    };
  }

  const stageCfg = spec.config.pipeline.find((s) => s.id === spec.stageId);
  const maxCheckFixLoops = stageCfg && stageCfg.kind === "DEVELOPMENT" ? stageCfg.maxCheckFixLoops : 2;

  const targetComponents = resolveComponentsWithDeps(spec.config, spec.componentIds);
  const envFiles = collectEnvFiles(targetComponents);
  const model = spec.model ?? spec.config.agent.models.developer;
  const timeoutMs = (spec.timeoutSec ?? spec.config.agent.timeoutMin.development * 60) * 1000;
  const mcpServers = resolveStageMcpServers(spec, "DEVELOPMENT");
  const mcpHint = formatMcpToolsPromptHint(mcpServers);

  let sessionId: string | null = null;
  let allCommandResults: WorkerCommandResult[] = [];
  let createdEnvPaths: readonly string[] = [];
  let totalUsage: TokenUsage | null = null;

  /**
   * Runs one Developer agent turn, records its session + usage, and maps a
   * timeout/cancel/non-zero exit to a failure. Returns `null` when the turn succeeded.
   */
  const runDevTurn = async (
    prompt: string,
    options: { resume: boolean; errorContext?: string },
  ): Promise<DevTurnFailure | null> => {
    const devResult = await harness.run({
      runId: spec.runId,
      repoDir,
      agentName: "sdlc-developer",
      agentDescription: "SDLC developer (full access, no git commit/push)",
      agentRolePrompt: DEVELOPER_ROLE_PROMPT,
      permissionMode: "full",
      model,
      prompt,
      llmProxyUrl: spec.llmProxyUrl,
      mcpProxyUrl: spec.mcpProxyUrl,
      mcpServers,
      runToken,
      providers: spec.config.agent.providers,
      ...(options.resume ? { sessionId } : {}),
      timeoutMs,
      secrets: Object.values(spec.resolvedSecrets),
      signal,
      control,
      onLine: log,
      onChatEvent,
    });
    sessionId = devResult.sessionId ?? sessionId;
    totalUsage = mergeTokenUsage(totalUsage, devResult.usage);

    const suffix = options.errorContext ? ` ${options.errorContext}` : "";
    if (devResult.timedOut) {
      return {
        ok: false,
        status: "TIMED_OUT",
        exitCode: devResult.exitCode,
        error: `Developer agent timed out${suffix}`,
      };
    }
    if (devResult.cancelled || signal.aborted || control?.isCancelled()) {
      return {
        ok: false,
        status: "CANCELLED",
        exitCode: devResult.exitCode || 1,
        error: control?.getCancelReason() ?? `Developer agent cancelled${suffix}`,
      };
    }
    if (devResult.exitCode !== 0) {
      return {
        ok: false,
        status: "FAILED",
        exitCode: devResult.exitCode,
        error: `Developer agent exited with code ${devResult.exitCode}${suffix}`,
      };
    }
    return null;
  };

  const checkAndFixOutcome = await withEnvFiles(
    repoDir,
    envFiles,
    spec.resolvedSecrets,
    async (envPaths): Promise<DevTurnFailure | { ok: true }> => {
      createdEnvPaths = envPaths;
      const contextText = await loadContextText(repoDir, spec.config.contextFiles, targetComponents);
      const basePrompt = spec.agentPrompt ?? "";
      const fullPrompt = [basePrompt, contextText, mcpHint]
        .filter((s) => Boolean(s && s.trim().length > 0))
        .join("\n\n");

      const initialFailure = await runDevTurn(fullPrompt, { resume: false });
      if (initialFailure) return initialFailure;

      for (let loop = 0; loop <= maxCheckFixLoops; loop += 1) {
        const pauseGate = await waitIfPausedBetweenSteps(control, log);
        if (pauseGate.cancelled) {
          return {
            ok: false,
            status: "CANCELLED",
            exitCode: 1,
            error: control?.getCancelReason() ?? "Developer run cancelled while paused",
          };
        }
        if (pauseGate.steerMessages.length > 0) {
          const steerPrompt = `Operator steering instruction(s):\n${pauseGate.steerMessages.join("\n")}\n\nApply these instructions before running checks.`;
          const steerFailure = await runDevTurn(steerPrompt, { resume: true });
          if (steerFailure) return steerFailure;
        }

        const changed = await getChangedFiles(spec.repo.defaultBranch, repoDir);
        const affected = affectedComponents(spec.config, changed);
        log(
          `Running checks/unitTests for ${affected.length} affected component(s): ${affected.map((c) => c.id).join(", ") || "(none)"}`,
          "system",
        );

        const iterationResults: WorkerCommandResult[] = [];
        let failureCommand: string | null = null;
        let failureOutput: string | null = null;
        let checkCancelled = false;
        const midCheckSteers: string[] = [];

        for (const comp of affected) {
          const cmds = [...comp.checks, ...comp.unitTests];
          if (cmds.length === 0) continue;
          const runRes = await runCommandList(
            repoDir,
            cmds,
            comp.id,
            spec.resolvedSecrets,
            spec.config.runtime.env,
            log,
            {
              // Developer intentionally modifies files and allowDirtyWorktree commands (e.g. lint --fix) are valid here.
              enforceCleanWorktree: false,
              signal,
              control,
            },
          );
          iterationResults.push(...runRes.results);
          if (runRes.cancelled) {
            checkCancelled = true;
            break;
          }
          if (runRes.steerMessages && runRes.steerMessages.length > 0) {
            midCheckSteers.push(...runRes.steerMessages);
            break;
          }
          if (!runRes.passed) {
            const failed = runRes.results.find((r) => !r.passed);
            failureCommand = failed?.command ?? "check";
            failureOutput = runRes.firstFailureOutput ?? failed?.error ?? "Check failed";
            break;
          }
        }

        allCommandResults = iterationResults;

        if (checkCancelled || signal.aborted || control?.isCancelled()) {
          return {
            ok: false,
            status: "CANCELLED",
            exitCode: 1,
            error: control?.getCancelReason() ?? "Developer run cancelled during checks",
          };
        }

        if (midCheckSteers.length > 0) {
          log("Applying operator steering instruction received during checks", "system");
          const midCheckFailure = await runDevTurn(
            `Operator steering instruction(s):\n${midCheckSteers.join("\n")}\n\nApply these instructions and ensure checks pass.`,
            { resume: true },
          );
          if (midCheckFailure) return midCheckFailure;
          loop -= 1;
          continue;
        }

        const postCheckGate = await waitIfPausedBetweenSteps(control, log);
        if (postCheckGate.cancelled) {
          return {
            ok: false,
            status: "CANCELLED",
            exitCode: 1,
            error: control?.getCancelReason() ?? "Developer run cancelled while paused",
          };
        }

        if (!failureCommand && postCheckGate.steerMessages.length === 0) {
          return { ok: true };
        }

        if (!failureCommand && postCheckGate.steerMessages.length > 0) {
          log("Applying operator steering instruction before commit; re-running checks", "system");
          const postCheckFailure = await runDevTurn(
            `Operator steering instruction(s):\n${postCheckGate.steerMessages.join("\n")}\n\nApply these instructions now.`,
            { resume: true },
          );
          if (postCheckFailure) return postCheckFailure;
          continue;
        }

        if (loop >= maxCheckFixLoops) {
          return {
            ok: false,
            status: "FAILED",
            exitCode: 1,
            error: `Checks still failing after ${maxCheckFixLoops} fix loop(s): ${failureCommand}`,
          };
        }

        const extraSteer =
          postCheckGate.steerMessages.length > 0
            ? `\n\nAlso apply these operator steering instructions:\n${postCheckGate.steerMessages.join("\n")}`
            : "";

        log(`Check failed (${failureCommand}); handing back to Developer (fix loop ${loop + 1}/${maxCheckFixLoops})`, "system");
        const fixFailure = await runDevTurn(
          `The following check failed after your changes. Fix the root cause without disabling the check.\n\nCommand: ${failureCommand}\n\nOutput:\n${failureOutput ?? ""}${extraSteer}`,
          { resume: true, errorContext: "during check-fix iteration" },
        );
        if (fixFailure) return fixFailure;
      }

      return { ok: true };
    },
  );

  const finalUsage = resolveStageUsage(control, totalUsage);

  if (!checkAndFixOutcome.ok) {
    return {
      status: checkAndFixOutcome.status,
      exitCode: checkAndFixOutcome.exitCode,
      error: checkAndFixOutcome.error,
      opencodeSessionId: sessionId,
      commandResults: allCommandResults,
      usage: finalUsage,
    };
  }

  const pushRes = await commitAndPush({
    branchName,
    message: spec.task.title,
    cwd: repoDir,
    gitProxyUrl: spec.gitProxyUrl,
    runToken,
    envFilePaths: createdEnvPaths,
    knownSecrets: Object.values(spec.resolvedSecrets),
    signal,
  });

  if (pushRes.noChanges && !spec.task.pullRequestNumber) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "Developer produced no changes to commit",
      opencodeSessionId: sessionId,
      commandResults: allCommandResults,
      commitSha: pushRes.headSha,
      changedFiles: [],
      usage: finalUsage,
    };
  }

  const changedFiles = await getChangedFiles(spec.repo.defaultBranch, repoDir);
  return {
    status: "COMPLETED",
    exitCode: 0,
    error: null,
    opencodeSessionId: sessionId,
    commandResults: allCommandResults,
    commitSha: pushRes.headSha,
    changedFiles,
    usage: finalUsage,
  };
}

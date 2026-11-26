import { affectedComponents, type WorkerCommandResult } from "@sdlc-ai/shared";
import { loadContextText } from "../context.js";
import { withEnvFiles } from "../env-files.js";
import { commitAndPush, getChangedFiles } from "../git.js";
import {
  collectEnvFiles,
  resolveComponentsWithDeps,
  runCommandList,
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

export async function runDevelopmentStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, harness, log, signal } = ctx;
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

  let sessionId: string | null = null;
  let allCommandResults: WorkerCommandResult[] = [];
  let createdEnvPaths: readonly string[] = [];

  const checkAndFixOutcome = await withEnvFiles(
    repoDir,
    envFiles,
    spec.resolvedSecrets,
    async (envPaths) => {
      createdEnvPaths = envPaths;
      const contextText = await loadContextText(repoDir, spec.config.contextFiles, targetComponents);
      const basePrompt = spec.agentPrompt ?? "";
      const fullPrompt = contextText ? `${basePrompt}\n\n${contextText}` : basePrompt;

      let devResult = await harness.run({
        runId: spec.runId,
        repoDir,
        agentName: "sdlc-developer",
        agentDescription: "SDLC developer (full access, no git commit/push)",
        agentRolePrompt: DEVELOPER_ROLE_PROMPT,
        permissionMode: "full",
        model,
        prompt: fullPrompt,
        llmProxyUrl: spec.llmProxyUrl,
        runToken,
        providers: spec.config.agent.providers,
        timeoutMs,
        secrets: Object.values(spec.resolvedSecrets),
        signal,
        onLine: log,
      });
      sessionId = devResult.sessionId;

      if (devResult.timedOut) {
        return {
          ok: false as const,
          status: "TIMED_OUT" as const,
          exitCode: devResult.exitCode,
          error: "Developer agent timed out",
        };
      }
      if (signal.aborted) {
        return {
          ok: false as const,
          status: "CANCELLED" as const,
          exitCode: devResult.exitCode || 1,
          error: "Developer agent cancelled",
        };
      }
      if (devResult.exitCode !== 0) {
        return {
          ok: false as const,
          status: "FAILED" as const,
          exitCode: devResult.exitCode,
          error: `Developer agent exited with code ${devResult.exitCode}`,
        };
      }

      for (let loop = 0; loop <= maxCheckFixLoops; loop += 1) {
        const changed = await getChangedFiles(spec.repo.defaultBranch, repoDir);
        const affected = affectedComponents(spec.config, changed);
        log(
          `Running checks/unitTests for ${affected.length} affected component(s): ${affected.map((c) => c.id).join(", ") || "(none)"}`,
          "system",
        );

        const iterationResults: WorkerCommandResult[] = [];
        let failureCommand: string | null = null;
        let failureOutput: string | null = null;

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
            },
          );
          iterationResults.push(...runRes.results);
          if (!runRes.passed) {
            const failed = runRes.results.find((r) => !r.passed);
            failureCommand = failed?.command ?? "check";
            failureOutput = runRes.firstFailureOutput ?? failed?.error ?? "Check failed";
            break;
          }
        }

        allCommandResults = iterationResults;

        if (!failureCommand) {
          return { ok: true as const };
        }

        if (loop >= maxCheckFixLoops) {
          return {
            ok: false as const,
            status: "FAILED" as const,
            exitCode: 1,
            error: `Checks still failing after ${maxCheckFixLoops} fix loop(s): ${failureCommand}`,
          };
        }

        log(`Check failed (${failureCommand}); handing back to Developer (fix loop ${loop + 1}/${maxCheckFixLoops})`, "system");
        devResult = await harness.run({
          runId: spec.runId,
          repoDir,
          agentName: "sdlc-developer",
          agentDescription: "SDLC developer (full access, no git commit/push)",
          agentRolePrompt: DEVELOPER_ROLE_PROMPT,
          permissionMode: "full",
          model,
          prompt: `The following check failed after your changes. Fix the root cause without disabling the check.\n\nCommand: ${failureCommand}\n\nOutput:\n${failureOutput ?? ""}`,
          llmProxyUrl: spec.llmProxyUrl,
          runToken,
          providers: spec.config.agent.providers,
          sessionId,
          timeoutMs,
          secrets: Object.values(spec.resolvedSecrets),
          signal,
          onLine: log,
        });
        sessionId = devResult.sessionId ?? sessionId;
        if (devResult.timedOut) {
          return {
            ok: false as const,
            status: "TIMED_OUT" as const,
            exitCode: devResult.exitCode,
            error: "Developer agent timed out during check-fix iteration",
          };
        }
        if (signal.aborted) {
          return {
            ok: false as const,
            status: "CANCELLED" as const,
            exitCode: devResult.exitCode || 1,
            error: "Developer agent cancelled during check-fix iteration",
          };
        }
        if (devResult.exitCode !== 0) {
          return {
            ok: false as const,
            status: "FAILED" as const,
            exitCode: devResult.exitCode,
            error: `Developer agent exited with code ${devResult.exitCode} during check-fix iteration`,
          };
        }
      }

      return { ok: true as const };
    },
  );

  if (!checkAndFixOutcome.ok) {
    return {
      status: checkAndFixOutcome.status,
      exitCode: checkAndFixOutcome.exitCode,
      error: checkAndFixOutcome.error,
      opencodeSessionId: sessionId,
      commandResults: allCommandResults,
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
  };
}

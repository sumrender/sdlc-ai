import { withEnvFiles } from "../env-files.js";
import {
  collectEnvFiles,
  resolveComponentsWithDeps,
  runCommandList,
  type StageContext,
  type StageOutcome,
} from "./common.js";

export async function runCommandGateStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, repoDir, log, signal } = ctx;
  const targetComponents = resolveComponentsWithDeps(spec.config, spec.componentIds);
  const envFiles = collectEnvFiles(targetComponents);
  const timeoutMs = spec.timeoutSec ? spec.timeoutSec * 1000 : undefined;

  const result = await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async () => {
    return runCommandList(
      repoDir,
      spec.commandGateCommands,
      null,
      spec.resolvedSecrets,
      spec.config.runtime.env,
      log,
      {
        enforceCleanWorktree: true,
        timeoutMs,
        signal,
      },
    );
  });

  if (result.passed) {
    return {
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      commandResults: result.results,
    };
  }

  const failed = result.results.find((r) => !r.passed);
  return {
    status: "FAILED",
    exitCode: failed?.exitCode ?? 1,
    error: result.firstFailureOutput ?? failed?.error ?? "Command gate failed",
    commandResults: result.results,
  };
}

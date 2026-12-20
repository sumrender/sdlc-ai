import type { StageContext, StageOutcome } from "./common.js";
import { runComponentVerification } from "./verify-common.js";

export async function runVerifyComponentStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, log, signal } = ctx;
  const compId = spec.verifyComponentId;
  const comp = spec.config.components.find((c) => c.id === compId);
  if (!comp || !comp.verify) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: `Component "${compId ?? ""}" or its verify config was not found`,
    };
  }

  const timeoutMs = spec.timeoutSec ? spec.timeoutSec * 1000 : undefined;
  const result = await runComponentVerification({
    spec,
    runToken,
    repoDir,
    component: comp,
    verify: comp.verify,
    log,
    signal,
    timeoutMs,
  });
  const { passed, commandResults, testSummary, artifacts, thrownError } = result;

  if (thrownError !== null) {
    return {
      status: signal.aborted ? "CANCELLED" : "FAILED",
      exitCode: 1,
      error: thrownError,
      commandResults,
      testSummary,
      artifacts,
    };
  }

  if (signal.aborted) {
    return {
      status: "CANCELLED",
      exitCode: 1,
      error: `Verification cancelled for component "${comp.id}"`,
      commandResults,
      testSummary,
      artifacts,
    };
  }

  const failedCmd = commandResults.find((r) => !r.passed);
  return {
    status: passed ? "COMPLETED" : "FAILED",
    exitCode: passed ? 0 : (failedCmd?.exitCode ?? 1),
    error: passed ? null : (failedCmd?.error ?? `Verification failed for component "${comp.id}"`),
    commandResults,
    testSummary,
    artifacts,
  };
}

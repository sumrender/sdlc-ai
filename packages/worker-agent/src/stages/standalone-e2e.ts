import type { WorkerCommandResult, WorkerTestSummary, WorkerUploadedArtifact } from "@sdlc-ai/shared";
import { getHeadSha } from "../git.js";
import type { StageContext, StageOutcome } from "./common.js";
import { runComponentVerification } from "./verify-common.js";

export async function runStandaloneE2eStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec, runToken, repoDir, log, signal } = ctx;
  const e2eOptions = spec.e2eOptions;
  if (!e2eOptions || e2eOptions.componentIds.length === 0) {
    return {
      status: "FAILED",
      exitCode: 1,
      error: "STANDALONE_E2E run requires e2eOptions.componentIds",
    };
  }

  const deadline = spec.timeoutSec ? Date.now() + spec.timeoutSec * 1000 : null;
  const multiComponent = e2eOptions.componentIds.length > 1;
  const allCommandResults: WorkerCommandResult[] = [];
  const allArtifacts: WorkerUploadedArtifact[] = [];
  const summarySections: string[] = [];

  let totalPassed: number | null = null;
  let totalFailed: number | null = null;
  let totalSkipped: number | null = null;
  let allComponentsPassed = true;
  let firstError: string | null = null;
  let firstFailedExitCode = 1;

  for (const compId of e2eOptions.componentIds) {
    if (signal.aborted) {
      return {
        status: "CANCELLED",
        exitCode: 1,
        error: "Standalone E2E run cancelled",
        commandResults: allCommandResults,
        artifacts: allArtifacts,
      };
    }

    const comp = spec.config.components.find((c) => c.id === compId);
    if (!comp || !comp.verify) {
      return {
        status: "FAILED",
        exitCode: 1,
        error: `Component "${compId}" or its verify config was not found`,
        commandResults: allCommandResults,
        artifacts: allArtifacts,
      };
    }

    const verify = comp.verify;
    const remainingMs = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
    const artifactPrefix = multiComponent ? comp.id : undefined;

    log(
      `[e2e] Running ${verify.runner} suite for component "${comp.id}" (video=${e2eOptions.capture.video}, trace=${e2eOptions.capture.trace}, htmlReport=${e2eOptions.capture.htmlReport})`,
      "system",
    );

    const result = await runComponentVerification({
      spec,
      runToken,
      repoDir,
      component: comp,
      verify,
      log,
      signal,
      timeoutMs: remainingMs,
      capture: e2eOptions.capture,
      grep: e2eOptions.grep,
      specPaths: e2eOptions.specPaths,
      artifactPrefix,
    });
    const compCommandResults = result.commandResults;
    const compSummary = result.testSummary;
    const compPassed = result.passed;
    allArtifacts.push(...result.artifacts);
    if (result.thrownError !== null) {
      firstError ??= result.thrownError;
      summarySections.push(`### ${comp.name}\n\nFAILED: ${result.thrownError}`);
    }

    allCommandResults.push(...compCommandResults);
    if (compSummary !== null) {
      const s: WorkerTestSummary = compSummary;
      if (s.passed !== null) totalPassed = (totalPassed ?? 0) + s.passed;
      if (s.failed !== null) totalFailed = (totalFailed ?? 0) + s.failed;
      if (s.skipped !== null) totalSkipped = (totalSkipped ?? 0) + s.skipped;
      if (s.summaryMarkdown) summarySections.push(s.summaryMarkdown);
    }

    if (!compPassed) {
      allComponentsPassed = false;
      const failedCmd = compCommandResults.find((r) => !r.passed);
      if (failedCmd) {
        firstFailedExitCode = failedCmd.exitCode;
        firstError ??= failedCmd.error ?? `Verification failed for component "${comp.id}"`;
      } else {
        firstError ??= `Verification failed for component "${comp.id}"`;
      }
    }
  }

  const commitSha = await getHeadSha(repoDir, signal).catch(() => null);

  if (signal.aborted) {
    return {
      status: "CANCELLED",
      exitCode: 1,
      error: "Standalone E2E run cancelled",
      commandResults: allCommandResults,
      testSummary: {
        passed: totalPassed,
        failed: totalFailed,
        skipped: totalSkipped,
        summaryMarkdown: summarySections.join("\n\n") || null,
        coverageChecked: false,
        generatedSpecPath: null,
      },
      commitSha,
      artifacts: allArtifacts,
    };
  }

  return {
    status: allComponentsPassed ? "COMPLETED" : "FAILED",
    exitCode: allComponentsPassed ? 0 : firstFailedExitCode,
    error: allComponentsPassed ? null : firstError,
    commandResults: allCommandResults,
    testSummary: {
      passed: totalPassed,
      failed: totalFailed,
      skipped: totalSkipped,
      summaryMarkdown: summarySections.join("\n\n") || null,
      coverageChecked: false,
      generatedSpecPath: null,
    },
    commitSha,
    artifacts: allArtifacts,
  };
}

import fs from "node:fs";
import type { WorkerCommandResult, WorkerTestSummary, WorkerUploadedArtifact } from "@sdlc-ai/shared";
import { runGenericVerify } from "../adapters/generic.js";
import { runPlaywrightVerify } from "../adapters/playwright.js";
import { withEnvFiles } from "../env-files.js";
import { getHeadSha } from "../git.js";
import { withSupervisedProcesses } from "../process-supervisor.js";
import {
  collectEnvFiles,
  resolveVerifyComponents,
  uploadProcessLogs,
  type StageContext,
  type StageOutcome,
} from "./common.js";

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
    const targetComponents = resolveVerifyComponents(spec.config, comp.id);
    const envFiles = collectEnvFiles(targetComponents);
    const remainingMs = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
    const artifactPrefix = multiComponent ? comp.id : undefined;

    let compCommandResults: WorkerCommandResult[] = [];
    let compSummary: WorkerTestSummary | null = null;
    let compPassed = false;
    let capturedProcessLogs: readonly string[] = [];

    log(
      `[e2e] Running ${verify.runner} suite for component "${comp.id}" (video=${e2eOptions.capture.video}, trace=${e2eOptions.capture.trace}, htmlReport=${e2eOptions.capture.htmlReport})`,
      "system",
    );

    try {
      compPassed = await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async () => {
        return withSupervisedProcesses(
          repoDir,
          comp,
          verify,
          spec.resolvedSecrets,
          spec.config.runtime.env,
          log,
          async (processLogPaths) => {
            capturedProcessLogs = processLogPaths;
            if (verify.runner === "playwright") {
              const pw = await runPlaywrightVerify({
                runId: spec.runId,
                repoDir,
                component: comp,
                verify,
                resolvedSecrets: spec.resolvedSecrets,
                globalEnv: spec.config.runtime.env,
                artifactUploadUrl: spec.artifactUploadUrl,
                runToken,
                capture: e2eOptions.capture,
                grep: e2eOptions.grep,
                specPaths: e2eOptions.specPaths,
                artifactPrefix,
                timeoutMs: remainingMs,
                signal,
                log,
              });
              compCommandResults = pw.commandResults;
              compSummary = pw.testSummary;
              allArtifacts.push(...pw.artifacts);
              return pw.passed;
            }

            const generic = await runGenericVerify({
              repoDir,
              component: comp,
              tests: verify.tests,
              resolvedSecrets: spec.resolvedSecrets,
              globalEnv: spec.config.runtime.env,
              artifactsDir: verify.artifactsDir,
              artifactUploadUrl: spec.artifactUploadUrl,
              runToken,
              artifactPrefix,
              timeoutMs: remainingMs,
              signal,
              log,
            });
            compCommandResults = generic.commandResults;
            compSummary = generic.testSummary;
            allArtifacts.push(...generic.artifacts);
            return generic.passed;
          },
          {
            signal,
            onProcessLogs: (paths) => {
              capturedProcessLogs = paths;
            },
          },
        );
      });

      if (!compPassed && capturedProcessLogs.length > 0) {
        const uploadedLogs = await uploadProcessLogs(
          spec.artifactUploadUrl,
          capturedProcessLogs,
          runToken,
          log,
          artifactPrefix,
        );
        allArtifacts.push(...uploadedLogs);
      }
    } catch (err) {
      compPassed = false;
      const errMsg = err instanceof Error ? err.message : String(err);
      firstError ??= errMsg;
      if (capturedProcessLogs.length > 0) {
        const uploadedLogs = await uploadProcessLogs(
          spec.artifactUploadUrl,
          capturedProcessLogs,
          runToken,
          log,
          artifactPrefix,
        );
        allArtifacts.push(...uploadedLogs);
      }
      summarySections.push(`### ${comp.name}\n\nFAILED: ${errMsg}`);
    } finally {
      for (const lp of capturedProcessLogs) {
        try {
          fs.unlinkSync(lp);
        } catch {
          // Ignore already-deleted temp process log.
        }
      }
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

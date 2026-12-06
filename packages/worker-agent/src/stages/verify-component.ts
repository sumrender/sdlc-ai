import fs from "node:fs";
import type { WorkerCommandResult, WorkerTestSummary, WorkerUploadedArtifact } from "@sdlc-ai/shared";
import { runGenericVerify } from "../adapters/generic.js";
import { runPlaywrightVerify } from "../adapters/playwright.js";
import { withEnvFiles } from "../env-files.js";
import { withSupervisedProcesses } from "../process-supervisor.js";
import {
  collectEnvFiles,
  resolveVerifyComponents,
  uploadProcessLogs,
  type StageContext,
  type StageOutcome,
} from "./common.js";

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

  const verify = comp.verify;
  const targetComponents = resolveVerifyComponents(spec.config, comp.id);
  const envFiles = collectEnvFiles(targetComponents);
  const timeoutMs = spec.timeoutSec ? spec.timeoutSec * 1000 : undefined;

  let commandResults: WorkerCommandResult[] = [];
  let testSummary: WorkerTestSummary | null = null;
  const artifacts: WorkerUploadedArtifact[] = [];
  let capturedProcessLogs: readonly string[] = [];

  try {
    const passed = await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async () => {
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
              timeoutMs,
              signal,
              log,
            });
            commandResults = pw.commandResults;
            testSummary = pw.testSummary;
            artifacts.push(...pw.artifacts);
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
            timeoutMs,
            signal,
            log,
          });
          commandResults = generic.commandResults;
          testSummary = generic.testSummary;
          artifacts.push(...generic.artifacts);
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

    if (!passed && capturedProcessLogs.length > 0) {
      const uploadedLogs = await uploadProcessLogs(
        spec.artifactUploadUrl,
        capturedProcessLogs,
        runToken,
        log,
      );
      artifacts.push(...uploadedLogs);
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
  } catch (err) {
    if (capturedProcessLogs.length > 0) {
      const uploadedLogs = await uploadProcessLogs(
        spec.artifactUploadUrl,
        capturedProcessLogs,
        runToken,
        log,
      );
      artifacts.push(...uploadedLogs);
    }
    return {
      status: signal.aborted ? "CANCELLED" : "FAILED",
      exitCode: 1,
      error: err instanceof Error ? err.message : String(err),
      commandResults,
      testSummary,
      artifacts,
    };
  } finally {
    for (const lp of capturedProcessLogs) {
      try {
        fs.unlinkSync(lp);
      } catch {
        // Ignore already-deleted temp process log.
      }
    }
  }
}

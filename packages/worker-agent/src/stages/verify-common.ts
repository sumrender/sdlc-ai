import fs from "node:fs";
import type {
  Component,
  RunSpec,
  VerifyCaptureConfig,
  VerifyConfig,
  WorkerCommandResult,
  WorkerTestSummary,
  WorkerUploadedArtifact,
} from "@sdlc-ai/shared";
import { getVerifyAdapter } from "../adapters/index.js";
import type { LogFn } from "../client.js";
import { withEnvFiles } from "../env-files.js";
import { withSupervisedProcesses } from "../process-supervisor.js";
import { collectEnvFiles, resolveVerifyComponents, uploadProcessLogs } from "./common.js";

export interface ComponentVerificationOptions {
  spec: RunSpec;
  runToken: string;
  repoDir: string;
  component: Component;
  verify: VerifyConfig;
  log: LogFn;
  signal: AbortSignal;
  timeoutMs?: number;
  capture?: VerifyCaptureConfig;
  grep?: string | null;
  specPaths?: readonly string[];
  artifactPrefix?: string;
}

export interface ComponentVerificationResult {
  passed: boolean;
  commandResults: WorkerCommandResult[];
  testSummary: WorkerTestSummary | null;
  artifacts: WorkerUploadedArtifact[];
  /** Set if an exception was thrown before or during adapter execution. */
  thrownError: string | null;
}

/**
 * Shared component verification lifecycle:
 * `withEnvFiles` -> `withSupervisedProcesses` -> adapter dispatch via registry ->
 * `uploadProcessLogs` on failure/error -> temp process log cleanup.
 */
export async function runComponentVerification(
  options: ComponentVerificationOptions,
): Promise<ComponentVerificationResult> {
  const {
    spec,
    runToken,
    repoDir,
    component,
    verify,
    log,
    signal,
    timeoutMs,
    capture,
    grep,
    specPaths,
    artifactPrefix,
  } = options;

  const targetComponents = resolveVerifyComponents(spec.config, component.id);
  const envFiles = collectEnvFiles(targetComponents);
  const adapter = getVerifyAdapter(verify.runner);

  let commandResults: WorkerCommandResult[] = [];
  let testSummary: WorkerTestSummary | null = null;
  const artifacts: WorkerUploadedArtifact[] = [];
  let capturedProcessLogs: readonly string[] = [];

  try {
    const passed = await withEnvFiles(repoDir, envFiles, spec.resolvedSecrets, async () => {
      return withSupervisedProcesses(
        repoDir,
        component,
        verify,
        spec.resolvedSecrets,
        spec.config.runtime.env,
        log,
        async (processLogPaths) => {
          capturedProcessLogs = processLogPaths;
          const result = await adapter.run({
            runId: spec.runId,
            repoDir,
            component,
            verify,
            resolvedSecrets: spec.resolvedSecrets,
            globalEnv: spec.config.runtime.env,
            artifactUploadUrl: spec.artifactUploadUrl,
            runToken,
            capture,
            grep,
            specPaths,
            artifactPrefix,
            timeoutMs,
            signal,
            log,
          });
          commandResults = result.commandResults;
          testSummary = result.testSummary;
          artifacts.push(...result.artifacts);
          return result.passed;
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
        artifactPrefix,
      );
      artifacts.push(...uploadedLogs);
    }

    return {
      passed,
      commandResults,
      testSummary,
      artifacts,
      thrownError: null,
    };
  } catch (err) {
    if (capturedProcessLogs.length > 0) {
      const uploadedLogs = await uploadProcessLogs(
        spec.artifactUploadUrl,
        capturedProcessLogs,
        runToken,
        log,
        artifactPrefix,
      );
      artifacts.push(...uploadedLogs);
    }
    return {
      passed: false,
      commandResults,
      testSummary,
      artifacts,
      thrownError: err instanceof Error ? err.message : String(err),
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

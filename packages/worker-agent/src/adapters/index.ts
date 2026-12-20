import type {
  Component,
  VerifyCaptureConfig,
  VerifyConfig,
  WorkerCommandResult,
  WorkerTestSummary,
  WorkerUploadedArtifact,
} from "@sdlc-ai/shared";
import type { LogFn } from "../client.js";
import { runGenericVerify } from "./generic.js";
import { runPlaywrightVerify } from "./playwright.js";

export interface VerifyAdapterRunOptions {
  runId: string;
  repoDir: string;
  component: Component;
  verify: VerifyConfig;
  resolvedSecrets: Record<string, string>;
  globalEnv: Record<string, string>;
  artifactUploadUrl: string;
  runToken: string;
  capture?: VerifyCaptureConfig;
  grep?: string | null;
  specPaths?: readonly string[];
  artifactPrefix?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  log: LogFn;
}

export interface VerifyAdapterResult {
  passed: boolean;
  commandResults: WorkerCommandResult[];
  testSummary: WorkerTestSummary;
  artifacts: WorkerUploadedArtifact[];
}

export interface VerifyAdapter {
  readonly runner: string;
  run(options: VerifyAdapterRunOptions): Promise<VerifyAdapterResult>;
}

const playwrightAdapter: VerifyAdapter = {
  runner: "playwright",
  run(options) {
    return runPlaywrightVerify({
      runId: options.runId,
      repoDir: options.repoDir,
      component: options.component,
      verify: options.verify,
      resolvedSecrets: options.resolvedSecrets,
      globalEnv: options.globalEnv,
      artifactUploadUrl: options.artifactUploadUrl,
      runToken: options.runToken,
      capture: options.capture,
      grep: options.grep,
      specPaths: options.specPaths,
      artifactPrefix: options.artifactPrefix,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      log: options.log,
    });
  },
};

const genericAdapter: VerifyAdapter = {
  runner: "generic",
  run(options) {
    return runGenericVerify({
      repoDir: options.repoDir,
      component: options.component,
      tests: options.verify.tests,
      resolvedSecrets: options.resolvedSecrets,
      globalEnv: options.globalEnv,
      artifactsDir: options.verify.artifactsDir,
      artifactUploadUrl: options.artifactUploadUrl,
      runToken: options.runToken,
      artifactPrefix: options.artifactPrefix,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      log: options.log,
    });
  },
};

const ADAPTER_REGISTRY: ReadonlyMap<string, VerifyAdapter> = new Map<string, VerifyAdapter>([
  [playwrightAdapter.runner, playwrightAdapter],
  [genericAdapter.runner, genericAdapter],
]);

export function getVerifyAdapter(runner: VerifyConfig["runner"] | string): VerifyAdapter {
  return ADAPTER_REGISTRY.get(runner) ?? genericAdapter;
}

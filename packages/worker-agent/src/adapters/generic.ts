import path from "node:path";
import {
  resolveSecretRefsOrThrow,
  type CommandSpec,
  type Component,
  type WorkerCommandResult,
  type WorkerTestSummary,
  type WorkerUploadedArtifact,
} from "@sdlc-ai/shared";
import type { LogFn } from "../client.js";
import { resolveSafeRepoPath } from "../env-files.js";
import { runShell, tailText } from "../shell.js";
import { collectAndUploadArtifactsFromDirs } from "./playwright.js";

export interface GenericVerifyOptions {
  repoDir: string;
  component: Component;
  tests: readonly CommandSpec[];
  resolvedSecrets: Record<string, string>;
  globalEnv: Record<string, string>;
  artifactsDir?: string;
  artifactUploadUrl?: string;
  runToken?: string;
  artifactPrefix?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  log: LogFn;
}

export interface GenericVerifyResult {
  passed: boolean;
  commandResults: WorkerCommandResult[];
  testSummary: WorkerTestSummary;
  artifacts: WorkerUploadedArtifact[];
}

export async function runGenericVerify(options: GenericVerifyOptions): Promise<GenericVerifyResult> {
  const { resolved: resolvedGlobalEnv } = resolveSecretRefsOrThrow(options.globalEnv, options.resolvedSecrets);
  const commandResults: WorkerCommandResult[] = [];
  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : null;

  for (const testCmd of options.tests) {
    const { resolved: cmdEnv } = resolveSecretRefsOrThrow(testCmd.env, options.resolvedSecrets);
    const mergedEnv: Record<string, string | undefined> = {
      ...resolvedGlobalEnv,
      ...cmdEnv,
      CI: cmdEnv.CI ?? resolvedGlobalEnv.CI,
    };
    const cwd = testCmd.cwd ? resolveSafeRepoPath(options.repoDir, testCmd.cwd) : path.resolve(options.repoDir);
    const remaining = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
    const cmdTimeout = testCmd.timeoutSec ? testCmd.timeoutSec * 1000 : remaining;

    options.log(`$ ${testCmd.command} (verify: ${testCmd.name})`, "system");
    const res = await runShell(testCmd.command, {
      cwd,
      env: mergedEnv,
      timeoutMs: cmdTimeout,
      signal: options.signal,
      onLine: (line, stream) => options.log(line, stream),
    });

    const isOptional = testCmd.optional ?? false;
    const ok = !res.timedOut && !res.cancelled && res.exitCode === 0;
    if (ok) {
      passedCount += 1;
    } else if (isOptional) {
      skippedCount += 1;
    } else {
      failedCount += 1;
    }

    const errorDetail = ok
      ? null
      : res.timedOut
        ? `Command "${testCmd.name}" timed out`
        : tailText(`${res.stdout}\n${res.stderr}`.trim(), 4000) || `Exited with code ${res.exitCode}`;

    commandResults.push({
      name: testCmd.name,
      command: testCmd.command,
      componentId: options.component.id,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      optional: isOptional,
      passed: ok || isOptional,
      error: errorDetail,
    });

    if (!ok && !isOptional) {
      break;
    }
  }

  const allPassed = commandResults.every((r) => r.passed);
  const summaryLines = [
    `### Verification Summary (${options.component.name})`,
    "",
    ...commandResults.map(
      (r) =>
        `- **${r.name}** (\`${r.command}\`): ${r.passed ? (r.optional && r.exitCode !== 0 ? "SKIPPED (optional)" : "PASSED") : `FAILED (exit ${r.exitCode})`} (${r.durationMs ?? 0}ms)`,
    ),
  ];

  const artifacts =
    options.artifactsDir && options.artifactUploadUrl && options.runToken
      ? await collectAndUploadArtifactsFromDirs(
          options.repoDir,
          [resolveSafeRepoPath(options.repoDir, options.artifactsDir)],
          options.artifactUploadUrl,
          options.runToken,
          options.log,
          { artifactPrefix: options.artifactPrefix },
        )
      : [];

  return {
    passed: allPassed,
    commandResults,
    testSummary: {
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
      summaryMarkdown: summaryLines.join("\n"),
      coverageChecked: false,
      generatedSpecPath: null,
    },
    artifacts,
  };
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  resolveSecretRefsOrThrow,
  type ArtifactType,
  type Component,
  type VerifyCaptureConfig,
  type VerifyConfig,
  type WorkerCommandResult,
  type WorkerTestSummary,
  type WorkerUploadedArtifact,
} from "@sdlc-ai/shared";
import { uploadArtifact, type LogFn } from "../client.js";
import { resolveSafeRepoPath } from "../env-files.js";
import { runShell, tailText } from "../shell.js";

const PlaywrightStatsSchema = z.object({
  expected: z.number().nonnegative().default(0),
  unexpected: z.number().nonnegative().default(0),
  flaky: z.number().nonnegative().default(0),
  skipped: z.number().nonnegative().default(0),
  duration: z.number().nonnegative().optional(),
});

interface PlaywrightSuiteNode {
  specs?: Array<{
    tests?: Array<{
      status?: string;
      results?: Array<{ status?: string; duration?: number }>;
    }>;
  }>;
  suites?: PlaywrightSuiteNode[];
}

const PlaywrightSuiteNodeSchema: z.ZodType<PlaywrightSuiteNode> = z.lazy(() =>
  z.object({
    specs: z
      .array(
        z.object({
          tests: z
            .array(
              z.object({
                status: z.string().optional(),
                results: z
                  .array(
                    z.object({
                      status: z.string().optional(),
                      duration: z.number().optional(),
                    }),
                  )
                  .optional(),
              }),
            )
            .optional(),
        }),
      )
      .optional(),
    suites: z.array(PlaywrightSuiteNodeSchema).optional(),
  }),
);

const PlaywrightReportSchema = z.object({
  stats: PlaywrightStatsSchema.optional(),
  suites: z.array(PlaywrightSuiteNodeSchema).optional(),
});

export interface ParsedPlaywrightCounts {
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  durationMs: number | null;
}

export function parsePlaywrightJsonReport(jsonText: string): ParsedPlaywrightCounts | null {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const parsed = PlaywrightReportSchema.safeParse(raw);
  if (!parsed.success) return null;

  if (parsed.data.stats) {
    const { expected, unexpected, flaky, skipped, duration } = parsed.data.stats;
    return {
      passed: Math.round(expected + flaky),
      failed: Math.round(unexpected),
      skipped: Math.round(skipped),
      durationMs: duration !== undefined ? Math.round(duration) : null,
    };
  }

  if (!parsed.data.suites) return null;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let durationMs = 0;

  const walk = (suite: PlaywrightSuiteNode): void => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const status = test.status ?? test.results?.at(-1)?.status;
        if (status === "expected" || status === "flaky" || status === "passed") passed += 1;
        else if (status === "unexpected" || status === "failed" || status === "timedOut") failed += 1;
        else if (status === "skipped") skipped += 1;
        for (const r of test.results ?? []) {
          if (typeof r.duration === "number" && r.duration > 0) {
            durationMs += r.duration;
          }
        }
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child);
    }
  };

  for (const rootSuite of parsed.data.suites) {
    walk(rootSuite);
  }

  return {
    passed,
    failed,
    skipped,
    durationMs: Math.round(durationMs),
  };
}

export function parsePlaywrightStdoutSummary(text: string): ParsedPlaywrightCounts {
  const count = (re: RegExp): number | null => {
    const matches = [...text.matchAll(new RegExp(re.source, "g"))];
    const last = matches.at(-1);
    return last && last[1] !== undefined ? Number(last[1]) : null;
  };
  return {
    passed: count(/(\d+)\s+passed/),
    failed: count(/(\d+)\s+failed/),
    skipped: count(/(\d+)\s+skipped/),
    durationMs: null,
  };
}

// Only `npm` swallows flags without `--`; `pnpm` forwards `--` literally into the child CLI,
// which causes Playwright to interpret subsequent flags as test filename filters.
const NEEDS_ARG_SEPARATOR = /(^|[;&|]\s*)npm\s/;

export function appendCliArg(command: string, arg: string): string {
  if (/(^|\s)--(\s|$)/.test(command)) return `${command} ${arg}`;
  return NEEDS_ARG_SEPARATOR.test(command) ? `${command} -- ${arg}` : `${command} ${arg}`;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isPlaywrightInvocation(command: string): boolean {
  return /playwright|test:e2e/i.test(command);
}

const PLAYWRIGHT_CONFIG_FILENAMES = [
  "playwright.config.ts",
  "playwright.config.mts",
  "playwright.config.cts",
  "playwright.config.js",
  "playwright.config.mjs",
  "playwright.config.cjs",
] as const;

export function findPlaywrightConfig(searchDirs: readonly string[]): string | null {
  for (const dir of searchDirs) {
    for (const filename of PLAYWRIGHT_CONFIG_FILENAMES) {
      const candidate = path.join(dir, filename);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function ensureGitExcludeEntry(repoDir: string, entry: string): void {
  const infoDir = path.join(repoDir, ".git", "info");
  if (!fs.existsSync(infoDir)) return;
  const excludePath = path.join(infoDir, "exclude");
  try {
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/);
    if (!lines.includes(entry)) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludePath, `${prefix}${entry}\n`, "utf8");
    }
  } catch {
    // Non-fatal; overlay file is removed in finally.
  }
}

export async function withPlaywrightCaptureOverlay<T>(
  repoDir: string,
  searchDirs: readonly string[],
  capture: VerifyCaptureConfig,
  command: string,
  log: LogFn,
  fn: (effectiveCommand: string) => Promise<T>,
): Promise<T> {
  if (
    !isPlaywrightInvocation(command) ||
    /--config(?:=|\s)|(?:^|\s)-c(?:\s|=)/.test(command) ||
    /[;&|]/.test(command)
  ) {
    return fn(command);
  }

  const baseConfigPath = findPlaywrightConfig(searchDirs);
  if (!baseConfigPath) {
    return fn(command);
  }

  const configDir = path.dirname(baseConfigPath);
  const baseName = path.basename(baseConfigPath);
  const ext = path.extname(baseConfigPath).toLowerCase();
  const isTs = ext === ".ts" || ext === ".mts" || ext === ".cts";
  const overlayExt = isTs ? ".ts" : ".mjs";
  const overlayName = `.sdlc-pw-overlay-${randomUUID().slice(0, 8)}.config${overlayExt}`;
  const overlayPath = path.join(configDir, overlayName);
  const importTarget = `./${baseName}`;

  const overlayContent =
    ext === ".cjs"
      ? [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          `const raw = require(${JSON.stringify(importTarget)});`,
          "const base = (raw && typeof raw === 'object' && 'default' in raw ? raw.default : raw) ?? {};",
          "export default {",
          "  ...base,",
          "  use: {",
          "    ...(base.use ?? {}),",
          `    video: ${JSON.stringify(capture.video)},`,
          `    trace: ${JSON.stringify(capture.trace)},`,
          "  },",
          "};",
          "",
        ].join("\n")
      : [
          `import rawBase from ${JSON.stringify(importTarget)};`,
          "const base = (rawBase && typeof rawBase === 'object' && 'default' in rawBase ? rawBase.default : rawBase) ?? {};",
          "export default {",
          "  ...base,",
          "  use: {",
          "    ...(base.use ?? {}),",
          `    video: ${JSON.stringify(capture.video)},`,
          `    trace: ${JSON.stringify(capture.trace)},`,
          "  },",
          "};",
          "",
        ].join("\n");

  const relExclude = path.relative(path.resolve(repoDir), overlayPath).split(path.sep).join("/");
  if (relExclude && !relExclude.startsWith("..")) {
    ensureGitExcludeEntry(repoDir, relExclude);
  }

  fs.writeFileSync(overlayPath, overlayContent, "utf8");
  const nextCommand = appendCliArg(command, `--config=${shellSingleQuote(overlayPath)}`);
  log(`[capture] Playwright overlay config applied (video=${capture.video}, trace=${capture.trace})`, "system");

  try {
    return await fn(nextCommand);
  } finally {
    try {
      fs.unlinkSync(overlayPath);
    } catch {
      // Ignore already-deleted overlay file.
    }
  }
}

function classifyArtifact(filePath: string): { type: ArtifactType; contentType: string } {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".webm":
      return { type: "VIDEO", contentType: "video/webm" };
    case ".mp4":
      return { type: "VIDEO", contentType: "video/mp4" };
    case ".png":
      return { type: "SCREENSHOT", contentType: "image/png" };
    case ".jpg":
    case ".jpeg":
      return { type: "SCREENSHOT", contentType: "image/jpeg" };
    case ".webp":
      return { type: "SCREENSHOT", contentType: "image/webp" };
    case ".zip":
      return { type: "TRACE", contentType: "application/zip" };
    case ".html":
      return { type: "REPORT", contentType: "text/html" };
    case ".json":
      return { type: "REPORT", contentType: "application/json" };
    case ".log":
    case ".txt":
      return { type: "LOG", contentType: "text/plain" };
    default:
      return { type: "REPORT", contentType: "application/octet-stream" };
  }
}

const MAX_ARTIFACT_FILES = 100;
const MAX_SINGLE_ARTIFACT_BYTES = 50 * 1024 * 1024;

function walkArtifactFiles(rootDir: string, currentDir: string, out: Array<{ absPath: string; relName: string }>): void {
  if (out.length >= MAX_ARTIFACT_FILES) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_ARTIFACT_FILES) break;
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkArtifactFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      out.push({ absPath: abs, relName: rel });
    }
  }
}

export interface CollectArtifactsOptions {
  artifactPrefix?: string;
}

export async function collectAndUploadArtifactsFromDirs(
  repoDir: string,
  candidateDirs: Iterable<string>,
  artifactUploadUrl: string,
  runToken: string,
  log: LogFn,
  options: CollectArtifactsOptions = {},
): Promise<WorkerUploadedArtifact[]> {
  const uploaded: WorkerUploadedArtifact[] = [];
  const uploadedAbs = new Set<string>();
  const prefix = options.artifactPrefix?.trim().replace(/^\/+|\/+$/g, "") || "";

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    const files: Array<{ absPath: string; relName: string }> = [];
    walkArtifactFiles(dir, dir, files);
    const dirBase = path.relative(path.resolve(repoDir), dir).split(path.sep).join("/") || path.basename(dir);

    for (const file of files) {
      if (uploadedAbs.has(file.absPath)) continue;
      uploadedAbs.add(file.absPath);
      const stat = fs.statSync(file.absPath);
      if (stat.size > MAX_SINGLE_ARTIFACT_BYTES) {
        log(`[warn] Skipping oversized artifact ${file.relName} (${stat.size} bytes)`, "system");
        continue;
      }
      const data = fs.readFileSync(file.absPath);
      const { type, contentType } = classifyArtifact(file.absPath);
      const artifactName = prefix ? `${prefix}/${dirBase}/${file.relName}` : `${dirBase}/${file.relName}`;
      try {
        const res = await uploadArtifact({ artifactUploadUrl }, { name: artifactName, type, contentType, data }, runToken);
        uploaded.push(res);
      } catch (err) {
        log(`[warn] Failed to upload artifact ${artifactName}: ${err instanceof Error ? err.message : String(err)}`, "system");
      }
    }
  }

  return uploaded;
}

export async function collectAndUploadPlaywrightArtifacts(
  repoDir: string,
  component: Component,
  verify: VerifyConfig,
  artifactUploadUrl: string,
  runToken: string,
  log: LogFn,
  options: CollectArtifactsOptions & { includeHtmlReport?: boolean } = {},
): Promise<WorkerUploadedArtifact[]> {
  const includeHtml = options.includeHtmlReport ?? true;
  const candidateDirs = new Set<string>();
  if (verify.artifactsDir) {
    candidateDirs.add(resolveSafeRepoPath(repoDir, verify.artifactsDir));
  }
  const compRoot = resolveSafeRepoPath(repoDir, component.dir);
  candidateDirs.add(path.join(compRoot, "test-results"));
  if (includeHtml) candidateDirs.add(path.join(compRoot, "playwright-report"));
  for (const testCmd of verify.tests) {
    if (testCmd.cwd) {
      const cwdRoot = resolveSafeRepoPath(repoDir, testCmd.cwd);
      candidateDirs.add(path.join(cwdRoot, "test-results"));
      if (includeHtml) candidateDirs.add(path.join(cwdRoot, "playwright-report"));
    }
  }
  candidateDirs.add(path.join(path.resolve(repoDir), "test-results"));
  if (includeHtml) candidateDirs.add(path.join(path.resolve(repoDir), "playwright-report"));

  return collectAndUploadArtifactsFromDirs(repoDir, candidateDirs, artifactUploadUrl, runToken, log, options);
}

export interface PlaywrightVerifyOptions {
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

export interface PlaywrightVerifyResult {
  passed: boolean;
  commandResults: WorkerCommandResult[];
  testSummary: WorkerTestSummary;
  artifacts: WorkerUploadedArtifact[];
}

export async function runPlaywrightVerify(options: PlaywrightVerifyOptions): Promise<PlaywrightVerifyResult> {
  const { resolved: resolvedGlobalEnv } = resolveSecretRefsOrThrow(options.globalEnv, options.resolvedSecrets);
  const commandResults: WorkerCommandResult[] = [];
  const hasExternalProcesses = options.verify.processes.length > 0;
  const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : null;
  const effectiveCapture: VerifyCaptureConfig = options.capture ??
    options.verify.capture ?? {
      video: "retain-on-failure",
      trace: "retain-on-failure",
      htmlReport: true,
    };
  const compRoot = resolveSafeRepoPath(options.repoDir, options.component.dir);

  let totalPassed: number | null = null;
  let totalFailed: number | null = null;
  let totalSkipped: number | null = null;
  let totalDurationMs = 0;

  for (let idx = 0; idx < options.verify.tests.length; idx += 1) {
    const testCmd = options.verify.tests[idx];
    if (!testCmd) continue;

    const { resolved: cmdEnv } = resolveSecretRefsOrThrow(testCmd.env, options.resolvedSecrets);
    const jsonOutputPath = path.join(
      os.tmpdir(),
      `sdlc-pw-results-${options.runId.replace(/[^A-Za-z0-9_-]+/g, "-")}-${idx}-${randomUUID().slice(0, 6)}.json`,
    );

    const cwd = testCmd.cwd ? resolveSafeRepoPath(options.repoDir, testCmd.cwd) : path.resolve(options.repoDir);
    const htmlOutputDir = path.join(cwd, "playwright-report");

    const mergedEnv: Record<string, string | undefined> = {
      ...resolvedGlobalEnv,
      ...cmdEnv,
      // Do not implicitly force CI=1 (especially when supervised processes exist).
      CI: cmdEnv.CI ?? resolvedGlobalEnv.CI,
      PLAYWRIGHT_JSON_OUTPUT_NAME: jsonOutputPath,
      ...(effectiveCapture.htmlReport
        ? {
            PLAYWRIGHT_HTML_OPEN: "never",
            PLAYWRIGHT_HTML_OUTPUT_DIR: htmlOutputDir,
          }
        : {}),
      ...(hasExternalProcesses
        ? {
            SDLC_EXTERNAL_SERVER: "1",
            PLAYWRIGHT_DISABLE_WEBSERVER: "1",
          }
        : {}),
    };

    let baseCommand = testCmd.command;
    if (
      isPlaywrightInvocation(baseCommand) &&
      !/--reporter(?:=|\s)/.test(baseCommand) &&
      !/[;&|]/.test(baseCommand)
    ) {
      baseCommand = appendCliArg(
        baseCommand,
        effectiveCapture.htmlReport ? "--reporter=list,json,html" : "--reporter=list,json",
      );
    }
    if (options.grep && isPlaywrightInvocation(baseCommand) && !/[;&|]/.test(baseCommand)) {
      baseCommand = appendCliArg(baseCommand, `--grep=${shellSingleQuote(options.grep)}`);
    }
    if (
      options.specPaths &&
      options.specPaths.length > 0 &&
      isPlaywrightInvocation(baseCommand) &&
      !/[;&|]/.test(baseCommand)
    ) {
      for (const specPath of options.specPaths) {
        baseCommand = appendCliArg(baseCommand, shellSingleQuote(specPath));
      }
    }

    const remaining = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
    const cmdTimeout = testCmd.timeoutSec ? testCmd.timeoutSec * 1000 : remaining;

    let combinedOutput = "";
    const res = await withPlaywrightCaptureOverlay(
      options.repoDir,
      [cwd, compRoot],
      effectiveCapture,
      baseCommand,
      options.log,
      async (effectiveCommand) => {
        options.log(`$ ${effectiveCommand} (playwright: ${testCmd.name})`, "system");
        return runShell(effectiveCommand, {
          cwd,
          env: mergedEnv,
          timeoutMs: cmdTimeout,
          signal: options.signal,
          onLine: (line, stream) => {
            combinedOutput += `${line}\n`;
            options.log(line, stream);
          },
        });
      },
    );
    totalDurationMs += res.durationMs;

    let counts: ParsedPlaywrightCounts | null = null;
    if (fs.existsSync(jsonOutputPath)) {
      try {
        counts = parsePlaywrightJsonReport(fs.readFileSync(jsonOutputPath, "utf8"));
      } catch {
        counts = null;
      } finally {
        try {
          fs.unlinkSync(jsonOutputPath);
        } catch {
          // Ignore.
        }
      }
    }
    if (!counts) {
      counts = parsePlaywrightStdoutSummary(combinedOutput);
    }

    if (counts.passed !== null || counts.failed !== null || counts.skipped !== null) {
      totalPassed = (totalPassed ?? 0) + (counts.passed ?? 0);
      totalFailed = (totalFailed ?? 0) + (counts.failed ?? 0);
      totalSkipped = (totalSkipped ?? 0) + (counts.skipped ?? 0);
    }

    const isOptional = testCmd.optional ?? false;
    const ok = !res.timedOut && !res.cancelled && res.exitCode === 0;
    const errorDetail = ok
      ? null
      : res.timedOut
        ? `Playwright command "${testCmd.name}" timed out`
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

  const artifacts = await collectAndUploadPlaywrightArtifacts(
    options.repoDir,
    options.component,
    options.verify,
    options.artifactUploadUrl,
    options.runToken,
    options.log,
    {
      artifactPrefix: options.artifactPrefix,
      includeHtmlReport: effectiveCapture.htmlReport,
    },
  );

  const allPassed = commandResults.every((r) => r.passed);
  const countLine =
    totalPassed === null && totalFailed === null
      ? "No Playwright test counts reported"
      : `${totalPassed ?? 0} passed, ${totalFailed ?? 0} failed, ${totalSkipped ?? 0} skipped (${totalDurationMs}ms)`;

  const summaryMarkdown = [
    `### Playwright Verification (${options.component.name})`,
    "",
    countLine,
    "",
    ...commandResults.map(
      (r) =>
        `- **${r.name}**: ${r.passed ? "PASSED" : `FAILED (exit ${r.exitCode})`} (${r.durationMs ?? 0}ms)`,
    ),
  ].join("\n");

  return {
    passed: allPassed,
    commandResults,
    testSummary: {
      passed: totalPassed,
      failed: totalFailed,
      skipped: totalSkipped,
      summaryMarkdown,
      coverageChecked: false,
      generatedSpecPath: null,
    },
    artifacts,
  };
}

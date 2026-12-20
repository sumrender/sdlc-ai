import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveEnvTemplate,
  resolveSecretRefsOrThrow,
  topologicalSortComponents,
  type CommandSpec,
  type Component,
  type EnvFileSpec,
  type McpStageKind,
  type ProjectConfigV3,
  type RunSpec,
  type WorkerCommandResult,
  type WorkerCompletionStatus,
  type WorkerUploadedArtifact,
  type PlannerOutput,
  type ReviewOutput,
  type TokenUsage,
  type WorkerTestSummary,
} from "@sdlc-ai/shared";
import { uploadArtifact, type LogFn } from "../client.js";
import type { RunControlMonitor } from "../control.js";
import { resolveSafeRepoPath } from "../env-files.js";
import type { AgentHarness, HarnessChatEvent, HarnessMcpServerEntry } from "../harness/types.js";
import { runCommand, runShell, tailText } from "../shell.js";

export interface StageContext {
  spec: RunSpec;
  runToken: string;
  repoDir: string;
  harness: AgentHarness;
  log: LogFn;
  onChatEvent?: (event: HarnessChatEvent) => void;
  signal: AbortSignal;
  control?: RunControlMonitor;
}

export interface StageOutcome {
  status: WorkerCompletionStatus;
  exitCode: number | null;
  error: string | null;
  opencodeSessionId?: string | null;
  planner?: PlannerOutput | null;
  review?: ReviewOutput | null;
  testSummary?: WorkerTestSummary | null;
  commandResults?: WorkerCommandResult[];
  commitSha?: string | null;
  changedFiles?: string[];
  artifacts?: WorkerUploadedArtifact[];
  usage?: TokenUsage | null;
}

export function mergeTokenUsage(
  a?: TokenUsage | null,
  b?: TokenUsage | null,
): TokenUsage | null {
  if (!a && !b) return null;
  const x = a ?? {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    pricingTier: null,
  };
  const y = b ?? {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    pricingTier: null,
  };
  return {
    inputTokens: x.inputTokens + y.inputTokens,
    outputTokens: x.outputTokens + y.outputTokens,
    reasoningTokens: x.reasoningTokens + y.reasoningTokens,
    cacheReadTokens: x.cacheReadTokens + y.cacheReadTokens,
    cacheWriteTokens: x.cacheWriteTokens + y.cacheWriteTokens,
    costUsd:
      x.costUsd !== null || y.costUsd !== null
        ? (x.costUsd ?? 0) + (y.costUsd ?? 0)
        : null,
    pricingTier: x.pricingTier ?? y.pricingTier ?? null,
  };
}

export function resolveStageUsage(
  control: RunControlMonitor | undefined,
  stageUsage: TokenUsage | null,
): TokenUsage | null {
  if (!control) return stageUsage;
  const mon = control.getTotalUsage();
  const monHasData =
    mon.inputTokens > 0 ||
    mon.outputTokens > 0 ||
    mon.reasoningTokens > 0 ||
    mon.cacheReadTokens > 0 ||
    mon.cacheWriteTokens > 0 ||
    mon.costUsd !== null;
  if (monHasData) return mon;
  return stageUsage ?? mon;
}

export async function waitIfPausedBetweenSteps(
  control: RunControlMonitor | undefined,
  log: LogFn,
): Promise<{ cancelled: boolean; steerMessages: string[] }> {
  if (!control) return { cancelled: false, steerMessages: [] };
  if (control.isCancelled()) return { cancelled: true, steerMessages: [] };
  if (control.isPauseRequested()) {
    log("[control] Run paused between steps; waiting for resume…", "system");
    const res = await control.waitWhilePaused();
    if (res.action === "cancel") {
      return { cancelled: true, steerMessages: [] };
    }
    return { cancelled: false, steerMessages: res.steerMessages };
  }
  const steers = control.consumeSteerMessages();
  if (steers.length > 0) {
    await control.reportState("RUNNING");
  }
  return { cancelled: false, steerMessages: steers };
}

export function resolveComponentsWithDeps(
  config: ProjectConfigV3,
  componentIds: readonly string[],
): Component[] {
  const ordered = topologicalSortComponents(config.components);
  if (componentIds.length === 0) {
    return ordered;
  }

  const byId = new Map(ordered.map((c) => [c.id, c]));
  const needed = new Set<string>();
  const queue = [...componentIds];

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || needed.has(id)) continue;
    const comp = byId.get(id);
    if (!comp) continue;
    needed.add(id);
    for (const dep of comp.dependsOn) {
      if (!needed.has(dep)) queue.push(dep);
    }
  }

  return ordered.filter((c) => needed.has(c.id));
}

export function resolveVerifyComponents(
  config: ProjectConfigV3,
  verifyComponentId: string,
): Component[] {
  const comp = config.components.find((c) => c.id === verifyComponentId);
  if (!comp) {
    return resolveComponentsWithDeps(config, [verifyComponentId]);
  }
  if (comp.verify?.setupComponents !== undefined) {
    const wanted = new Set<string>([comp.id, ...comp.verify.setupComponents]);
    return topologicalSortComponents(config.components).filter((c) => wanted.has(c.id));
  }
  if (comp.verify?.includeDependencySetup === false) {
    return [comp];
  }
  return resolveComponentsWithDeps(config, [comp.id]);
}

export function collectEnvFiles(components: readonly Component[]): EnvFileSpec[] {
  const out: EnvFileSpec[] = [];
  const seen = new Set<string>();
  for (const comp of components) {
    for (const ef of comp.envFiles) {
      if (!seen.has(ef.path)) {
        seen.add(ef.path);
        out.push(ef);
      }
    }
  }
  return out;
}

function getSetupHashFile(repoDir: string): string {
  const repoKey = createHash("sha256").update(path.resolve(repoDir)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `.sdlc-setup-hash-${repoKey}`);
}

export async function runSetupCommands(
  spec: RunSpec,
  repoDir: string,
  targetComponents: readonly Component[],
  log: LogFn,
  signal: AbortSignal,
  options?: { skipGlobalSetup?: boolean },
): Promise<void> {
  const commands: CommandSpec[] = [
    ...(options?.skipGlobalSetup ? [] : spec.config.runtime.globalSetup),
    ...targetComponents.flatMap((c) => c.setup),
  ];
  if (commands.length === 0) return;

  const setupHashFile = getSetupHashFile(repoDir);
  const setupHash = createHash("sha256")
    .update(JSON.stringify({ repoDir: path.resolve(repoDir), commands }))
    .digest("hex");

  try {
    if (fs.existsSync(setupHashFile)) {
      const existing = fs.readFileSync(setupHashFile, "utf8").trim();
      if (existing === setupHash) {
        log(`Setup skipped (cached · ${setupHash.slice(0, 12)})`, "system");
        return;
      }
    }
  } catch {
    // Ignore cache read error and run setup commands.
  }

  const { resolved: globalEnv } = resolveSecretRefsOrThrow(
    spec.config.runtime.env,
    spec.resolvedSecrets,
  );

  for (const cmd of commands) {
    const { resolved: cmdEnv } = resolveSecretRefsOrThrow(cmd.env, spec.resolvedSecrets);
    const mergedEnv: Record<string, string | undefined> = {
      ...globalEnv,
      ...cmdEnv,
      CI: cmdEnv.CI ?? globalEnv.CI,
    };
    const cwd = cmd.cwd ? resolveSafeRepoPath(repoDir, cmd.cwd) : path.resolve(repoDir);
    log(`$ ${cmd.command} (setup: ${cmd.name})`, "system");
    const res = await runShell(cmd.command, {
      cwd,
      env: mergedEnv,
      timeoutMs: (cmd.timeoutSec ?? 900) * 1000,
      signal,
      onLine: (line, stream) => log(line, stream),
    });

    if (res.timedOut) {
      throw new Error(`Setup command "${cmd.name}" timed out`);
    }
    if (res.cancelled) {
      throw new Error(`Setup command "${cmd.name}" cancelled`);
    }
    if (res.exitCode !== 0) {
      if (cmd.optional) {
        log(`[warn] Optional setup command "${cmd.name}" failed (exit ${res.exitCode})`, "system");
        continue;
      }
      throw new Error(
        `Setup command "${cmd.name}" failed (exit ${res.exitCode}): ${tailText(`${res.stdout}\n${res.stderr}`, 2000)}`,
      );
    }
  }

  try {
    fs.writeFileSync(setupHashFile, setupHash, "utf8");
  } catch {
    // Ignore non-fatal cache write error.
  }
}

async function getDirtyStatusSet(repoDir: string): Promise<Set<string>> {
  const res = await runCommand(
    "git",
    ["status", "--porcelain=v1", "-z", "--", ".", ":!.opencode"],
    { cwd: repoDir },
  );
  const out = new Set<string>();
  if (res.exitCode !== 0) return out;
  for (const entry of res.stdout.split("\0")) {
    if (entry.length > 0) out.add(entry);
  }
  return out;
}

export interface RunCommandListOptions {
  enforceCleanWorktree?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  control?: RunControlMonitor;
}

export async function runCommandList(
  repoDir: string,
  commands: readonly CommandSpec[],
  componentId: string | null,
  resolvedSecrets: Record<string, string>,
  globalEnv: Record<string, string>,
  log: LogFn,
  options: RunCommandListOptions = {},
): Promise<{
  passed: boolean;
  results: WorkerCommandResult[];
  firstFailureOutput: string | null;
  cancelled?: boolean;
  steerMessages?: string[];
}> {
  const { resolved: resolvedGlobal } = resolveSecretRefsOrThrow(globalEnv, resolvedSecrets);
  const results: WorkerCommandResult[] = [];
  const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : null;
  let firstFailureOutput: string | null = null;

  for (const cmd of commands) {
    if (options.control) {
      const gate = await waitIfPausedBetweenSteps(options.control, log);
      if (gate.cancelled) {
        return {
          passed: false,
          results,
          firstFailureOutput: options.control.getCancelReason() ?? "Run cancelled",
          cancelled: true,
          steerMessages: [],
        };
      }
      if (gate.steerMessages.length > 0) {
        return {
          passed: false,
          results,
          firstFailureOutput: null,
          cancelled: false,
          steerMessages: gate.steerMessages,
        };
      }
    }

    const { resolved: cmdEnv } = resolveSecretRefsOrThrow(cmd.env, resolvedSecrets);
    const mergedEnv: Record<string, string | undefined> = {
      ...resolvedGlobal,
      ...cmdEnv,
      CI: cmdEnv.CI ?? resolvedGlobal.CI,
    };
    const cwd = cmd.cwd ? resolveSafeRepoPath(repoDir, cmd.cwd) : path.resolve(repoDir);
    const remaining = deadline !== null ? Math.max(1000, deadline - Date.now()) : undefined;
    const timeoutMs = cmd.timeoutSec ? cmd.timeoutSec * 1000 : remaining;

    const beforeStatus =
      options.enforceCleanWorktree && !cmd.allowDirtyWorktree
        ? await getDirtyStatusSet(repoDir)
        : null;

    log(`$ ${cmd.command}${cmd.optional ? " (optional)" : ""}`, "system");
    const res = await runShell(cmd.command, {
      cwd,
      env: mergedEnv,
      timeoutMs,
      signal: options.signal,
      onLine: (line, stream) => log(line, stream),
    });

    const isOptional = cmd.optional ?? false;
    let passed = !res.timedOut && !res.cancelled && res.exitCode === 0;
    let errorMsg: string | null = null;

    if (!passed) {
      const detail = res.timedOut
        ? `Command "${cmd.name}" timed out`
        : tailText(`${res.stdout}\n${res.stderr}`.trim(), 8000) || `Exited with code ${res.exitCode}`;
      errorMsg = detail;
      if (isOptional) {
        log(`[warn] Optional command "${cmd.name}" failed (exit ${res.exitCode}); continuing`, "system");
        passed = true;
      } else {
        firstFailureOutput ??= detail;
      }
    } else if (beforeStatus !== null) {
      const afterStatus = await getDirtyStatusSet(repoDir);
      const newlyDirty = [...afterStatus].filter((entry) => !beforeStatus.has(entry));
      if (newlyDirty.length > 0) {
        passed = false;
        errorMsg = `Command "${cmd.name}" dirtied the worktree (allowDirtyWorktree is false): ${newlyDirty.map((e) => e.slice(3)).join(", ")}`;
        firstFailureOutput ??= errorMsg;
      }
    }

    results.push({
      name: cmd.name,
      command: cmd.command,
      componentId,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      optional: isOptional,
      passed,
      error: errorMsg,
    });

    if (!passed) {
      return { passed: false, results, firstFailureOutput };
    }
  }

  return { passed: true, results, firstFailureOutput: null };
}

export async function uploadProcessLogs(
  artifactUploadUrl: string,
  logPaths: readonly string[],
  runToken: string,
  log: LogFn,
  prefix?: string,
): Promise<WorkerUploadedArtifact[]> {
  const uploaded: WorkerUploadedArtifact[] = [];
  const cleanPrefix = prefix?.trim().replace(/^\/+|\/+$/g, "") || "";
  for (const logPath of logPaths) {
    if (!fs.existsSync(logPath)) continue;
    try {
      const data = fs.readFileSync(logPath);
      const baseName = `process-logs/${path.basename(logPath)}`;
      const name = cleanPrefix ? `${cleanPrefix}/${baseName}` : baseName;
      const artifact = await uploadArtifact(
        { artifactUploadUrl },
        { name, type: "LOG", contentType: "text/plain", data },
        runToken,
      );
      uploaded.push(artifact);
    } catch (err) {
      log(
        `[warn] Failed to upload process log ${path.basename(logPath)}: ${err instanceof Error ? err.message : String(err)}`,
        "system",
      );
    }
  }
  return uploaded;
}

export function resolveStageMcpServers(spec: RunSpec, stage: McpStageKind): HarnessMcpServerEntry[] {
  const out: HarnessMcpServerEntry[] = [];
  for (const srv of spec.config.agent.mcpServers) {
    if (!srv.enabled || !srv.stages.includes(stage)) continue;
    if (srv.type === "remote") {
      if (!spec.mcpProxyUrl) continue;
      out.push({
        type: "remote",
        id: srv.id,
        ...(srv.name ? { name: srv.name } : {}),
        timeoutMs: srv.timeoutMs,
      });
    } else {
      const environment: Record<string, string> = {};
      for (const [k, rawVal] of Object.entries(srv.env)) {
        try {
          environment[k] = resolveEnvTemplate(rawVal, spec.resolvedSecrets, { throwOnMissing: true });
        } catch (err) {
          throw new Error(
            `MCP server "${srv.id}" env "${k}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      out.push({
        type: "local",
        id: srv.id,
        ...(srv.name ? { name: srv.name } : {}),
        command: srv.command,
        ...(srv.cwd ? { cwd: srv.cwd } : {}),
        ...(Object.keys(environment).length > 0 ? { environment } : {}),
        timeoutMs: srv.timeoutMs,
      });
    }
  }
  return out;
}

export function formatMcpToolsPromptHint(servers: readonly HarnessMcpServerEntry[]): string | null {
  if (servers.length === 0) return null;
  const list = servers
    .map((s) => (s.name && s.name !== s.id ? `- \`${s.id}\` (${s.name})` : `- \`${s.id}\``))
    .join("\n");
  return `## Connected External MCP Tool Servers\n\nYou have access to external tools via these MCP servers when task context or specs require them:\n${list}`;
}

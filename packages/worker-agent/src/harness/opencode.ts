import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets, type TokenUsage } from "@sdlc-ai/shared";
import { emptyTokenUsage } from "../control.js";
import { runCommand, tailText, type RunCommandOptions, type RunCommandResult } from "../shell.js";
import { formatOpenCodeEvent, type StepUsage } from "./event-formatter.js";
import type {
  AgentHarness,
  AgentPermissionMode,
  HarnessMcpServerEntry,
  HarnessProviderEntry,
  HarnessResult,
  HarnessRunOptions,
} from "./types.js";

const READ_ONLY_PERMISSION = `permission:
  edit: deny
  webfetch: deny
  question: deny
  external_directory: deny
  bash:
    "*": deny
    "git status*": allow
    "git log*": allow
    "git diff*": allow
    "git show*": allow
    "git blame*": allow
    "git ls-files*": allow
    "git branch --show-current": allow
    "git branch --list*": allow
    "git branch -a*": allow
    "git branch -r*": allow
    "git branch -v*": allow
    "git rev-parse*": allow
    "git merge-base*": allow
    "git shortlog*": allow
    "git tag -l*": allow
    "git tag --list*": allow
    "git describe*": allow
    "ls*": allow
    "cat *": allow
    "head *": allow
    "tail *": allow
    "wc *": allow
    "find *": allow
    "grep *": allow
    "rg *": allow
    "tree*": allow
    "file *": allow
    "stat *": allow
    "pwd": allow`;

const FULL_PERMISSION = `permission:
  edit: allow
  webfetch: deny
  question: deny
  external_directory: deny
  bash:
    "*": allow
    "git commit*": deny
    "git push*": deny
    "git remote*": deny
    "git config*": deny`;

export function normalizeModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.includes("/") ? trimmed : `opencode/${trimmed}`;
}

export function buildAgentMarkdown(
  description: string,
  permissionMode: AgentPermissionMode,
  rolePrompt: string,
): string {
  const permission = permissionMode === "read-only" ? READ_ONLY_PERMISSION : FULL_PERMISSION;
  return `---
description: ${description}
mode: primary
${permission}
---
${rolePrompt.trim()}
`;
}

export interface OpenCodeProviderConfigEntry {
  npm?: string;
  options: {
    baseURL: string;
    apiKey: string;
  };
  models?: Record<
    string,
    {
      name?: string;
      options: {
        baseURL: string;
        apiKey: string;
      };
    }
  >;
}

export interface OpenCodeMcpTimeout {
  startup?: number;
  catalog?: number;
  execution?: number;
}

export interface OpenCodeMcpRemoteEntry {
  type: "remote";
  url: string;
  headers: Record<string, string>;
  oauth: false;
  disabled: boolean;
  timeout?: OpenCodeMcpTimeout;
}

export interface OpenCodeMcpLocalEntry {
  type: "local";
  command: string[];
  cwd?: string;
  environment?: Record<string, string>;
  disabled: boolean;
  timeout?: OpenCodeMcpTimeout;
}

export type OpenCodeMcpServerEntry = OpenCodeMcpRemoteEntry | OpenCodeMcpLocalEntry;

export interface OpenCodeConfig {
  $schema: string;
  provider: Record<string, OpenCodeProviderConfigEntry>;
  mcp?: {
    servers: Record<string, OpenCodeMcpServerEntry>;
  };
}

// OpenCode v2.0.8 has native SDK adapters for these built-in provider IDs.
// Any other/custom provider ID needs `npm: "@ai-sdk/openai-compatible"` so
// OpenCode can instantiate a compatible transport against `llmProxyUrl`.
const BUILTIN_OPENCODE_PROVIDERS = new Set([
  "opencode",
  "opencode-go",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "groq",
  "mistral",
  "xai",
  "deepseek",
  "togetherai",
  "cerebras",
  "deepinfra",
  "azure",
  "amazon-bedrock",
  "google-vertex",
  "ollama",
]);

export function splitProviderAndModel(normalizedModel: string): { provider: string; modelId: string; variant?: string } {
  const slashIdx = normalizedModel.indexOf("/");
  if (slashIdx <= 0) {
    const hashIdx = normalizedModel.indexOf("#");
    const modelId = (hashIdx >= 0 ? normalizedModel.slice(0, hashIdx) : normalizedModel).trim() || normalizedModel;
    const variant = hashIdx >= 0 ? normalizedModel.slice(hashIdx + 1).trim() || undefined : undefined;
    return { provider: "opencode", modelId, ...(variant ? { variant } : {}) };
  }
  const provider = normalizedModel.slice(0, slashIdx).trim();
  const rest = normalizedModel.slice(slashIdx + 1).trim();
  const hashIdx = rest.indexOf("#");
  const modelId = (hashIdx >= 0 ? rest.slice(0, hashIdx) : rest).trim() || rest;
  const variant = hashIdx >= 0 ? rest.slice(hashIdx + 1).trim() || undefined : undefined;
  return { provider, modelId, ...(variant ? { variant } : {}) };
}

export function buildOpenCodeConfig(
  normalizedModel: string,
  llmProxyUrl: string,
  runToken: string,
  providers?: Record<string, HarnessProviderEntry>,
  mcpProxyUrl?: string,
  mcpServers?: readonly HarnessMcpServerEntry[],
  extraModels: readonly string[] = [],
): OpenCodeConfig {
  const baseProxy = llmProxyUrl.replace(/\/+$/, "");
  const modelRefs = [normalizedModel, ...extraModels]
    .map((m) => m.trim())
    .filter((m) => m.length > 0)
    .map((m) => splitProviderAndModel(normalizeModel(m)));

  const providerNames = new Set<string>(["opencode", "opencode-go", ...modelRefs.map((m) => m.provider)]);
  for (const name of Object.keys(providers ?? {})) {
    if (name.trim().length > 0) {
      providerNames.add(name.trim());
    }
  }

  const modelsByProvider = new Map<string, Set<string>>();
  for (const ref of modelRefs) {
    if (ref.modelId.length === 0) continue;
    let set = modelsByProvider.get(ref.provider);
    if (!set) {
      set = new Set<string>();
      modelsByProvider.set(ref.provider, set);
    }
    set.add(ref.modelId);
  }

  const provider: OpenCodeConfig["provider"] = {};
  for (const name of providerNames) {
    const proxyBaseUrl = `${baseProxy}/${name}`;
    const entry: OpenCodeProviderConfigEntry = {
      options: {
        baseURL: proxyBaseUrl,
        apiKey: runToken,
      },
    };
    if (!BUILTIN_OPENCODE_PROVIDERS.has(name)) {
      entry.npm = "@ai-sdk/openai-compatible";
    }
    const providerModels = modelsByProvider.get(name);
    if (providerModels && providerModels.size > 0) {
      // OpenCode v2.0.8 requires explicit model entries for unlisted models and
      // model-level options.baseURL to override built-in catalog endpoints (e.g. opencode/big-pickle).
      entry.models = {};
      for (const modelId of providerModels) {
        entry.models[modelId] = {
          name: modelId,
          options: {
            baseURL: proxyBaseUrl,
            apiKey: runToken,
          },
        };
      }
    }
    provider[name] = entry;
  }

  const servers: Record<string, OpenCodeMcpServerEntry> = {};
  const baseMcpProxy = mcpProxyUrl?.replace(/\/+$/, "");
  for (const srv of mcpServers ?? []) {
    const timeout: OpenCodeMcpTimeout | undefined =
      srv.timeoutMs !== undefined
        ? { startup: srv.timeoutMs, catalog: srv.timeoutMs, execution: srv.timeoutMs }
        : undefined;

    if (srv.type === "remote") {
      if (!baseMcpProxy) continue;
      servers[srv.id] = {
        type: "remote",
        url: `${baseMcpProxy}/${encodeURIComponent(srv.id)}`,
        headers: {
          Authorization: `Bearer ${runToken}`,
        },
        oauth: false,
        disabled: false,
        ...(timeout ? { timeout } : {}),
      };
    } else {
      servers[srv.id] = {
        type: "local",
        command: [...srv.command],
        ...(srv.cwd ? { cwd: srv.cwd } : {}),
        ...(srv.environment && Object.keys(srv.environment).length > 0
          ? { environment: { ...srv.environment } }
          : {}),
        disabled: false,
        ...(timeout ? { timeout } : {}),
      };
    }
  }

  const hasMcpServers = Object.keys(servers).length > 0;
  return {
    $schema: "https://opencode.ai/config.json",
    provider,
    ...(hasMcpServers ? { mcp: { servers } } : {}),
  };
}

export async function getTrackedOpencodeAgentFiles(repoDir: string): Promise<Set<string>> {
  const tracked = new Set<string>();
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    return tracked;
  }
  try {
    const res = await runCommand("git", ["ls-files", "-z", "--", ".opencode/agent"], { cwd: repoDir });
    if (res.exitCode === 0) {
      for (const rel of res.stdout.split("\0")) {
        if (rel) {
          tracked.add(path.resolve(repoDir, rel));
        }
      }
    }
  } catch {
    // Ignore git probe errors; treat as no tracked files known.
  }
  return tracked;
}

/**
 * Removes SDLC-generated `.opencode/agent/sdlc-*.md` files without touching
 * any repository-tracked `.opencode/` files, and prunes `.opencode/agent` /
 * `.opencode` only when empty.
 */
export async function cleanupSdlcOpenCodeFiles(
  repoDir: string,
  extraAgentFiles: readonly string[] = [],
): Promise<void> {
  const opencodeDir = path.join(repoDir, ".opencode");
  const agentDir = path.join(opencodeDir, "agent");
  const tracked = await getTrackedOpencodeAgentFiles(repoDir);

  const candidates = new Set<string>(extraAgentFiles.map((f) => path.resolve(f)));
  if (fs.existsSync(agentDir)) {
    try {
      for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
        if (entry.isFile() && /^sdlc-.*\.md$/i.test(entry.name)) {
          candidates.add(path.resolve(agentDir, entry.name));
        }
      }
    } catch {
      // Ignore readdir errors.
    }
  }

  for (const absPath of candidates) {
    if (tracked.has(absPath)) continue;
    try {
      fs.unlinkSync(absPath);
    } catch {
      // Ignore already-removed files.
    }
  }

  for (const dir of [agentDir, opencodeDir]) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // Ignore non-empty or already-removed directory.
    }
  }
}

type JsonObject = Record<string, unknown>;

function tryParseJson(line: string): JsonObject | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

function pick(obj: unknown, ...paths: string[]): unknown {
  for (const p of paths) {
    let cur: unknown = obj;
    for (const key of p.split(".")) {
      if (cur === null || cur === undefined || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      cur = (cur as JsonObject)[key];
    }
    if (cur !== undefined && cur !== null) return cur;
  }
  return undefined;
}

function extractSessionId(event: JsonObject): string | null {
  const value = pick(
    event,
    "sessionID",
    "sessionId",
    "session_id",
    "part.sessionID",
    "info.sessionID",
    "properties.sessionID",
    "properties.info.id",
  );
  return typeof value === "string" ? value : null;
}

function extractPartId(event: JsonObject): string | null {
  const value = pick(event, "part.id", "properties.part.id", "id");
  return typeof value === "string" ? value : null;
}

function extractText(event: JsonObject): string | null {
  const rawPart = pick(event, "part", "properties.part");
  const part =
    rawPart !== null && rawPart !== undefined && typeof rawPart === "object"
      ? (rawPart as JsonObject)
      : event;
  if (part.type === "text" && typeof part.text === "string") return part.text;
  if (event.type === "text" && typeof event.text === "string") return event.text;
  return null;
}

export function formatSteerContinuationPrompt(steers: readonly string[]): string {
  const lines = steers.map((msg, i) => (steers.length > 1 ? `${i + 1}. ${msg}` : msg)).join("\n");
  return `Operator steering instruction(s) received while running:\n${lines}\n\nAcknowledge and follow these instructions as you continue and complete the task.`;
}

function extractEventType(event: JsonObject): string | null {
  const rawPart = pick(event, "part", "properties.part");
  const part =
    rawPart !== null && rawPart !== undefined && typeof rawPart === "object"
      ? (rawPart as JsonObject)
      : event;
  if (typeof part.type === "string") return part.type;
  if (typeof event.type === "string") return event.type;
  return null;
}

function extractReasoningText(event: JsonObject): string | null {
  const rawPart = pick(event, "part", "properties.part");
  const part =
    rawPart !== null && rawPart !== undefined && typeof rawPart === "object"
      ? (rawPart as JsonObject)
      : event;
  if (part.type === "reasoning" && typeof part.text === "string") return part.text;
  if (event.type === "reasoning" && typeof event.text === "string") return event.text;
  return null;
}

export function formatSteerLogSummary(steers: readonly string[]): string {
  const joined = steers.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ");
  const truncated = joined.length <= 160 ? joined : `${joined.slice(0, 159)}…`;
  return `[control] ⚡ Steer: ${truncated}`;
}

async function readGitWorkspaceSummary(
  execCommand: CommandRunner,
  repoDir: string,
): Promise<{ status: string; diffStat: string }> {
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    return { status: "", diffStat: "" };
  }
  let status = "";
  let diffStat = "";
  try {
    const statusRes = await execCommand("git", ["status", "--short"], { cwd: repoDir, timeoutMs: 5000 });
    if (statusRes.exitCode === 0) status = statusRes.stdout.trim();
  } catch {
    // Ignore git probe errors.
  }
  try {
    const diffRes = await execCommand("git", ["diff", "--stat"], { cwd: repoDir, timeoutMs: 5000 });
    if (diffRes.exitCode === 0) diffStat = diffRes.stdout.trim();
  } catch {
    // Ignore git probe errors.
  }
  return { status, diffStat };
}

export async function buildFallbackContextPrompt(
  execCommand: CommandRunner,
  basePrompt: string,
  repoDir: string,
  priorProse: string,
  steers: readonly string[],
): Promise<string> {
  const sections: string[] = [basePrompt.trim()];
  const gitSummary = await readGitWorkspaceSummary(execCommand, repoDir);
  if (gitSummary.status || gitSummary.diffStat) {
    const parts: string[] = [];
    if (gitSummary.status) parts.push(`git status --short:\n${gitSummary.status}`);
    if (gitSummary.diffStat) parts.push(`git diff --stat:\n${gitSummary.diffStat}`);
    sections.push(`## Current Workspace State\n\n\`\`\`\n${parts.join("\n\n")}\n\`\`\``);
  }
  const proseTail = tailText(priorProse.trim(), 3000).trim();
  if (proseTail) {
    sections.push(`## Prior Agent Output (tail)\n\n${proseTail}`);
  }
  if (steers.length > 0) {
    sections.push(
      `## Operator Steering Instructions\n\n${steers.map((s, idx) => `${idx + 1}. ${s}`).join("\n")}`,
    );
  }
  sections.push("Continue from the current workspace state and complete the task.");
  return sections.filter((s) => s.length > 0).join("\n\n");
}

export function extractJsonBlock(text: string): unknown | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/g)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const match = fenced[i];
    const candidate = match?.[1];
    if (!candidate) continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try earlier block.
    }
  }
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as unknown;
    } catch {
      // Not valid JSON.
    }
  }
  return null;
}

export type CommandRunner = (
  bin: string,
  args: readonly string[],
  options?: RunCommandOptions,
) => Promise<RunCommandResult>;

/**
 * OpenCode CLI harness with isolated `OPENCODE_CONFIG`, dynamic `.opencode/agent/*.md`,
 * JSONL event streaming, secret redaction, and session-resume fallback.
 */
export class OpenCodeHarness implements AgentHarness {
  constructor(private readonly execCommand: CommandRunner = runCommand) {}

  async run(options: HarnessRunOptions): Promise<HarnessResult> {
    const fullModel = normalizeModel(options.model);
    const agentFile = path.join(options.repoDir, ".opencode", "agent", `${options.agentName}.md`);
    const trackedAgents = await getTrackedOpencodeAgentFiles(options.repoDir);
    const isAgentTracked = trackedAgents.has(path.resolve(agentFile));
    const priorTrackedContent =
      isAgentTracked && fs.existsSync(agentFile) ? fs.readFileSync(agentFile, "utf8") : null;

    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(
      agentFile,
      buildAgentMarkdown(options.agentDescription, options.permissionMode, options.agentRolePrompt),
      "utf8",
    );

    const safeRunId = options.runId.replace(/[^A-Za-z0-9_-]+/g, "-");
    const configPath = path.join(os.tmpdir(), `sdlc-opencode-${safeRunId}-${randomUUID().slice(0, 8)}.json`);
    const configJson = buildOpenCodeConfig(
      fullModel,
      options.llmProxyUrl,
      options.runToken,
      options.providers,
      options.mcpProxyUrl,
      options.mcpServers,
    );
    fs.writeFileSync(configPath, JSON.stringify(configJson, null, 2), { encoding: "utf8", mode: 0o600 });

    const mcpSecrets = (options.mcpServers ?? []).flatMap((srv) =>
      srv.type === "local" && srv.environment ? Object.values(srv.environment).filter((v) => v.length >= 4) : [],
    );
    const secrets = [
      options.runToken,
      ...(options.secrets ?? []),
      ...Object.values(options.env ?? {}).filter((v) => v.length >= 4),
      ...mcpSecrets,
    ].filter((s) => s.length > 0);
    const scrub = (s: string): string => (secrets.length > 0 ? redactSecrets(s, secrets) : s);

    const totalUsage: TokenUsage = emptyTokenUsage();
    const recordStepUsage = (step: StepUsage): void => {
      totalUsage.inputTokens += step.inputTokens;
      totalUsage.outputTokens += step.outputTokens;
      totalUsage.reasoningTokens += step.reasoningTokens;
      totalUsage.cacheReadTokens += step.cacheReadTokens;
      totalUsage.cacheWriteTokens += step.cacheWriteTokens;
      if (step.costUsd !== null) {
        totalUsage.costUsd = (totalUsage.costUsd ?? 0) + step.costUsd;
      }
      options.control?.addStepUsage(step);
    };

    const invokeOnce = async (
      sessionId: string | null | undefined,
      prompt: string,
      timeoutMs: number,
      signal: AbortSignal | undefined,
    ): Promise<Omit<HarnessResult, "usage">> => {
      const args = [
        "run",
        "--standalone",
        "--format",
        "json",
        "--agent",
        options.agentName,
        "--model",
        fullModel,
      ];
      if (sessionId) {
        args.push("--session", sessionId);
      }

      const parts = new Map<string, string>();
      const reasoningParts = new Map<string, string>();
      const completedToolPartIds = new Set<string>();
      let anonymous = "";
      let capturedSessionId: string | null = null;

      const emitTextLines = (rawText: string): void => {
        for (const l of rawText.split(/\r?\n/)) {
          const trimmedEnd = l.trimEnd();
          if (trimmedEnd.trim().length > 0) {
            options.onLine(scrub(trimmedEnd), "stdout");
          }
        }
      };

      const res = await this.execCommand("opencode", args, {
        cwd: options.repoDir,
        stdin: prompt,
        env: {
          ...(options.env ?? {}),
          OPENCODE_CONFIG: configPath,
          OPENCODE_API_KEY: options.runToken,
          OPENCODE_DISABLE_MODELS_FETCH: "1",
        },
        timeoutMs,
        signal,
        onLine: (line, stream) => {
          if (!line.trim()) return;
          const event = tryParseJson(line);
          if (!event) {
            if (stream === "stdout") anonymous += `${line}\n`;
            options.onLine(scrub(stream === "stderr" ? `[stderr] ${line}` : line), stream);
            return;
          }
          const sid = extractSessionId(event);
          if (sid) {
            capturedSessionId ??= sid;
            options.control?.setSessionId(capturedSessionId);
          }

          const eventType = extractEventType(event);
          const partId = extractPartId(event);

          if (eventType === "text") {
            const text = extractText(event);
            if (text) {
              if (partId) {
                const prev = parts.get(partId);
                if (prev === undefined) {
                  parts.set(partId, text);
                  emitTextLines(text);
                } else if (text === prev) {
                  // Exact duplicate snapshot for the same part.id; skip emitting.
                } else if (text.startsWith(prev)) {
                  const suffix = text.slice(prev.length);
                  parts.set(partId, text);
                  emitTextLines(suffix);
                } else {
                  const combined = `${prev}${text}`;
                  parts.set(partId, combined);
                  emitTextLines(text);
                }
              } else {
                anonymous += text;
                emitTextLines(text);
              }
            }
            return;
          }

          if (eventType === "reasoning") {
            const reasoning = extractReasoningText(event);
            if (reasoning && reasoning.trim().length > 0) {
              if (partId) {
                const prev = reasoningParts.get(partId);
                if (prev === undefined) {
                  reasoningParts.set(partId, reasoning);
                  options.onLine(scrub(`Thinking: ${reasoning.trim()}`), "stdout");
                } else if (reasoning === prev) {
                  // Exact duplicate reasoning snapshot; skip emitting.
                } else if (reasoning.startsWith(prev)) {
                  const suffix = reasoning.slice(prev.length).trim();
                  reasoningParts.set(partId, reasoning);
                  if (suffix.length > 0) {
                    options.onLine(scrub(`Thinking: ${suffix}`), "stdout");
                  }
                } else {
                  reasoningParts.set(partId, `${prev}${reasoning}`);
                  const cleaned = reasoning.trim();
                  if (cleaned.length > 0) {
                    options.onLine(scrub(`Thinking: ${cleaned}`), "stdout");
                  }
                }
              } else {
                options.onLine(scrub(`Thinking: ${reasoning.trim()}`), "stdout");
              }
            }
            return;
          }

          if (
            (eventType === "tool" || eventType === "tool_use" || eventType === "tool-invocation") &&
            partId &&
            completedToolPartIds.has(partId)
          ) {
            return;
          }

          const formatted = formatOpenCodeEvent(event, options.repoDir);
          if (formatted.stepUsage) {
            recordStepUsage(formatted.stepUsage);
          }
          if (
            (eventType === "tool" || eventType === "tool_use" || eventType === "tool-invocation") &&
            partId &&
            formatted.lines.length > 0
          ) {
            completedToolPartIds.add(partId);
          }
          for (const outLine of formatted.lines) {
            options.onLine(scrub(outLine.text), outLine.stream);
          }
        },
      });

      const combinedText = [...parts.values(), anonymous].join("\n").trim();
      return {
        text: scrub(combinedText),
        sessionId: capturedSessionId,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        cancelled: res.cancelled,
      };
    };

    try {
      let remainingTimeoutMs = options.timeoutMs;
      let currentSessionId = options.sessionId ?? null;
      let currentPrompt = options.prompt;
      let accumulatedProse = "";
      const accumulatedSteers: string[] = [];

      const buildResumePrompt = async (
        sessionId: string | null,
        steers: readonly string[],
        accumulatedProse: string,
        allSteers: readonly string[],
      ): Promise<string> => {
        if (steers.length > 0) {
          return sessionId
            ? formatSteerContinuationPrompt(steers)
            : buildFallbackContextPrompt(
                this.execCommand,
                options.prompt,
                options.repoDir,
                accumulatedProse,
                allSteers,
              );
        }
        return sessionId
          ? "Continue from where you left off and finish the task."
          : buildFallbackContextPrompt(
              this.execCommand,
              options.prompt,
              options.repoDir,
              accumulatedProse,
              allSteers,
            );
      };

      const handleControlInterruption = async (
        sessionId: string | null,
        accumulatedProse: string,
        allSteers: string[],
      ): Promise<{ cancelled: boolean; nextPrompt: string }> => {
        const control = options.control;
        if (!control) return { cancelled: false, nextPrompt: currentPrompt };

        if (control.isPauseRequested()) {
          options.onLine("[control] Run paused; waiting for resume…", "system");
          const waitRes = await control.waitWhilePaused();
          if (waitRes.action === "cancel") {
            return { cancelled: true, nextPrompt: currentPrompt };
          }
          if (waitRes.steerMessages.length > 0) {
            allSteers.push(...waitRes.steerMessages);
            options.onLine(scrub(formatSteerLogSummary(waitRes.steerMessages)), "system");
          } else {
            options.onLine("[control] Resuming run", "system");
          }
          const nextPrompt = await buildResumePrompt(sessionId, waitRes.steerMessages, accumulatedProse, allSteers);
          return { cancelled: false, nextPrompt };
        }

        const steers = control.consumeSteerMessages();
        if (steers.length > 0) {
          allSteers.push(...steers);
          options.onLine(scrub(formatSteerLogSummary(steers)), "system");
          await control.reportState("RUNNING");
          const nextPrompt = await buildResumePrompt(sessionId, steers, accumulatedProse, allSteers);
          return { cancelled: false, nextPrompt };
        }

        const nextPrompt = await buildResumePrompt(sessionId, [], accumulatedProse, allSteers);
        return { cancelled: false, nextPrompt };
      };

      while (true) {
        if (options.signal?.aborted || options.control?.isCancelled()) {
          return {
            text: scrub(accumulatedProse.trim()),
            sessionId: currentSessionId,
            exitCode: 1,
            timedOut: false,
            cancelled: true,
            usage: totalUsage,
          };
        }

        if (options.control?.isPauseRequested() || options.control?.hasPendingSteer()) {
          const ctrlOutcome = await handleControlInterruption(currentSessionId, accumulatedProse, accumulatedSteers);
          if (ctrlOutcome.cancelled) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: 1,
              timedOut: false,
              cancelled: true,
              usage: totalUsage,
            };
          }
          currentPrompt = ctrlOutcome.nextPrompt;
        }

        const invocationSessionId = currentSessionId;
        const segSignal = options.control ? options.control.beginSegment(options.signal) : options.signal;
        const segStartMs = Date.now();
        let result: Omit<HarnessResult, "usage">;
        try {
          result = await invokeOnce(invocationSessionId, currentPrompt, Math.max(1000, remainingTimeoutMs), segSignal);
        } finally {
          options.control?.endSegment();
        }
        remainingTimeoutMs = Math.max(0, remainingTimeoutMs - (Date.now() - segStartMs));

        if (result.sessionId) {
          currentSessionId = result.sessionId;
        }
        if (result.text) {
          accumulatedProse = accumulatedProse ? `${accumulatedProse}\n${result.text}` : result.text;
        }

        if (options.control && !result.timedOut && !options.signal?.aborted && !options.control.isCancelled()) {
          await options.control.takePendingInterruption();
        }

        if (options.signal?.aborted || options.control?.isCancelled()) {
          return {
            text: scrub(accumulatedProse.trim()),
            sessionId: currentSessionId,
            exitCode: result.exitCode || 1,
            timedOut: false,
            cancelled: true,
            usage: totalUsage,
          };
        }

        if (
          options.control?.wasSegmentInterrupted() ||
          options.control?.isPauseRequested() ||
          options.control?.hasPendingSteer()
        ) {
          const ctrlOutcome = await handleControlInterruption(currentSessionId, accumulatedProse, accumulatedSteers);
          if (ctrlOutcome.cancelled) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: 1,
              timedOut: false,
              cancelled: true,
              usage: totalUsage,
            };
          }
          currentPrompt = ctrlOutcome.nextPrompt;

          if (remainingTimeoutMs <= 0) {
            return {
              text: scrub(accumulatedProse.trim()),
              sessionId: currentSessionId,
              exitCode: result.exitCode || 1,
              timedOut: true,
              cancelled: false,
              usage: totalUsage,
            };
          }
          continue;
        }

        const usedSession = Boolean(invocationSessionId);
        if (
          usedSession &&
          result.exitCode !== 0 &&
          !result.timedOut &&
          !options.signal?.aborted &&
          !options.control?.isCancelled()
        ) {
          options.onLine(
            `[harness] opencode resume failed (exit ${result.exitCode}); retrying fresh without --session`,
            "system",
          );
          currentSessionId = null;
          currentPrompt = await buildFallbackContextPrompt(
            this.execCommand,
            options.prompt,
            options.repoDir,
            accumulatedProse,
            accumulatedSteers,
          );
          if (remainingTimeoutMs > 0) {
            continue;
          }
        }

        return {
          text: scrub(accumulatedProse.trim() || result.text),
          sessionId: currentSessionId,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          cancelled: false,
          usage: totalUsage,
        };
      }
    } finally {
      try {
        fs.unlinkSync(configPath);
      } catch {
        // Ignore already-deleted config file.
      }
      if (priorTrackedContent !== null) {
        try {
          fs.writeFileSync(agentFile, priorTrackedContent, "utf8");
        } catch {
          // Ignore restore failure.
        }
      } else {
        await cleanupSdlcOpenCodeFiles(options.repoDir, [agentFile]);
      }
    }
  }
}

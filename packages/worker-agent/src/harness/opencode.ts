import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "@sdlc-ai/shared";
import { runCommand, type RunCommandOptions, type RunCommandResult } from "../shell.js";
import type { AgentHarness, AgentPermissionMode, HarnessProviderEntry, HarnessResult, HarnessRunOptions } from "./types.js";

const READ_ONLY_PERMISSION = `permission:
  edit: deny
  webfetch: deny
  bash:
    "*": deny
    "git status*": allow
    "git log*": allow
    "git diff*": allow
    "git show*": allow
    "git blame*": allow
    "git ls-files*": allow
    "ls*": allow
    "cat *": allow
    "head *": allow
    "tail *": allow
    "wc *": allow
    "find *": allow
    "grep *": allow
    "rg *": allow
    "tree*": allow
    "pwd": allow`;

const FULL_PERMISSION = `permission:
  edit: allow
  webfetch: deny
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

export interface OpenCodeConfig {
  $schema: string;
  provider: Record<string, OpenCodeProviderConfigEntry>;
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

function splitProviderAndModel(normalizedModel: string): { provider: string; modelId: string } {
  const slashIdx = normalizedModel.indexOf("/");
  if (slashIdx <= 0) {
    const modelId = normalizedModel.split("#")[0]?.trim() || normalizedModel;
    return { provider: "opencode", modelId };
  }
  const provider = normalizedModel.slice(0, slashIdx).trim();
  const rest = normalizedModel.slice(slashIdx + 1).trim();
  const modelId = rest.split("#")[0]?.trim() || rest;
  return { provider, modelId };
}

export function buildOpenCodeConfig(
  normalizedModel: string,
  llmProxyUrl: string,
  runToken: string,
  providers?: Record<string, HarnessProviderEntry>,
): OpenCodeConfig {
  const baseProxy = llmProxyUrl.replace(/\/+$/, "");
  const { provider: activeProvider, modelId } = splitProviderAndModel(normalizedModel);
  const providerNames = new Set<string>(["opencode", activeProvider]);
  for (const name of Object.keys(providers ?? {})) {
    if (name.trim().length > 0) {
      providerNames.add(name.trim());
    }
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
    if (name === activeProvider && modelId.length > 0) {
      // OpenCode v2.0.8 requires explicit model entries for unlisted models and
      // model-level options.baseURL to override built-in catalog endpoints (e.g. opencode/big-pickle).
      entry.models = {
        [modelId]: {
          name: modelId,
          options: {
            baseURL: proxyBaseUrl,
            apiKey: runToken,
          },
        },
      };
    }
    provider[name] = entry;
  }

  return {
    $schema: "https://opencode.ai/config.json",
    provider,
  };
}

async function getTrackedOpencodeAgentFiles(repoDir: string): Promise<Set<string>> {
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

function describeEvent(event: JsonObject): string | null {
  const rawPart = pick(event, "part", "properties.part");
  const part =
    rawPart !== null && rawPart !== undefined && typeof rawPart === "object"
      ? (rawPart as JsonObject)
      : event;
  const type =
    typeof part.type === "string"
      ? part.type
      : typeof event.type === "string"
        ? event.type
        : null;
  if (!type) return null;

  switch (type) {
    case "text":
      return typeof part.text === "string" ? part.text : null;
    case "tool":
    case "tool_use":
    case "tool-invocation": {
      const tool = pick(part, "tool", "name", "state.title") ?? "tool";
      const status = pick(part, "state.status");
      const title = pick(part, "state.title");
      return `[tool] ${String(tool)}${status ? ` (${String(status)})` : ""}${title ? ` ${String(title)}` : ""}`;
    }
    case "step-start":
    case "step_start":
      return "[step] start";
    case "step-finish":
    case "step_finish":
      return "[step] finish";
    case "reasoning":
      return typeof part.text === "string" ? `[reasoning] ${part.text}` : null;
    case "error":
      return `[error] ${JSON.stringify(pick(event, "error", "properties.error") ?? event)}`;
    default:
      return `[${type}]`;
  }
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
    );
    fs.writeFileSync(configPath, JSON.stringify(configJson, null, 2), { encoding: "utf8", mode: 0o600 });

    const secrets = [
      options.runToken,
      ...(options.secrets ?? []),
      ...Object.values(options.env ?? {}),
    ].filter((s) => s.length > 0);
    const scrub = (s: string): string => (secrets.length > 0 ? redactSecrets(s, secrets) : s);

    const invokeOnce = async (sessionId: string | null | undefined): Promise<HarnessResult> => {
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
      let anonymous = "";
      let capturedSessionId: string | null = null;

      const res = await this.execCommand("opencode", args, {
        cwd: options.repoDir,
        stdin: options.prompt,
        env: {
          ...(options.env ?? {}),
          OPENCODE_CONFIG: configPath,
          OPENCODE_API_KEY: options.runToken,
          OPENCODE_DISABLE_MODELS_FETCH: "1",
        },
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        onLine: (line, stream) => {
          if (!line.trim()) return;
          const event = tryParseJson(line);
          if (!event) {
            if (stream === "stdout") anonymous += `${line}\n`;
            options.onLine(scrub(stream === "stderr" ? `[stderr] ${line}` : line), stream);
            return;
          }
          capturedSessionId ??= extractSessionId(event);
          const text = extractText(event);
          if (text) {
            const id = extractPartId(event);
            if (id) parts.set(id, text);
            else anonymous += text;
          }
          const display = describeEvent(event);
          if (display) options.onLine(scrub(display), "stdout");
        },
      });

      const combinedText = [...parts.values(), anonymous].join("\n").trim();
      return {
        text: scrub(combinedText),
        sessionId: capturedSessionId,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
      };
    };

    try {
      let result = await invokeOnce(options.sessionId);
      if (options.sessionId && result.exitCode !== 0 && !result.timedOut && !options.signal?.aborted) {
        options.onLine(
          `[harness] opencode resume failed (exit ${result.exitCode}); retrying fresh without --session`,
          "system",
        );
        result = await invokeOnce(null);
      }
      return result;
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

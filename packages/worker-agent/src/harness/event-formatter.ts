import path from "node:path";
import type { WorkerLogStream } from "@sdlc-ai/shared";

export type JsonObject = Record<string, unknown>;

export interface StepUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

export interface FormattedLogLine {
  text: string;
  stream: WorkerLogStream;
}

export interface FormattedEventResult {
  lines: FormattedLogLine[];
  stepUsage: StepUsage | null;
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

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function relativizeRepoPath(rawPath: string | null | undefined, repoDir: string): string {
  if (!rawPath) return ".";
  const trimmed = rawPath.trim();
  if (!trimmed) return ".";
  if (!path.isAbsolute(trimmed)) {
    return trimmed.replace(/\\/g, "/").replace(/^\.\//, "") || ".";
  }
  const resolvedRepo = path.resolve(repoDir);
  const resolvedTarget = path.resolve(trimmed);
  const rel = path.relative(resolvedRepo, resolvedTarget);
  if (rel === "") return ".";
  if (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return trimmed;
}

function formatDurationMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m${rem}s`;
}

function extractDurationMs(part: JsonObject): number | null {
  const start = asNumber(pick(part, "state.time.start", "time.start"));
  const end = asNumber(pick(part, "state.time.end", "time.end"));
  if (start !== null && end !== null && end >= start) {
    return end - start;
  }
  const explicit = asNumber(pick(part, "state.metadata.metadata.durationMs", "state.metadata.durationMs", "durationMs"));
  return explicit !== null && explicit >= 0 ? explicit : null;
}

function collapseWhitespace(value: string, maxLen = 180): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function firstMeaningfulLine(raw: string | null | undefined, maxLen = 200): string | null {
  if (!raw) return null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[-=*#]{3,}$/.test(trimmed)) continue;
    return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
  }
  return null;
}

function extractStepUsage(event: JsonObject, part: JsonObject): StepUsage | null {
  const tokensObj = pick(part, "tokens") ?? pick(event, "tokens") ?? pick(part, "usage") ?? pick(event, "usage");
  const rawCost = asNumber(pick(part, "cost") ?? pick(event, "cost"));
  const costUsd = rawCost !== null && rawCost >= 0 ? rawCost : null;

  if (!tokensObj || typeof tokensObj !== "object") {
    if (costUsd === null) return null;
    return {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd,
    };
  }

  const inputTokens = asNonNegInt(pick(tokensObj, "input", "input_tokens", "prompt_tokens"));
  const outputTokens = asNonNegInt(pick(tokensObj, "output", "output_tokens", "completion_tokens"));
  const reasoningTokens = asNonNegInt(pick(tokensObj, "reasoning", "reasoning_tokens"));
  const cacheReadTokens = asNonNegInt(pick(tokensObj, "cache.read", "cache_read", "cacheRead", "cached_tokens"));
  const cacheWriteTokens = asNonNegInt(pick(tokensObj, "cache.write", "cache_write", "cacheWrite"));

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
  };
}

function extractEditDiffCounts(part: JsonObject): { additions: number; deletions: number } | null {
  const files = pick(part, "state.metadata.metadata.files", "state.metadata.files");
  if (Array.isArray(files) && files.length > 0 && files[0] && typeof files[0] === "object") {
    const first = files[0] as JsonObject;
    const additions = asNumber(first.additions);
    const deletions = asNumber(first.deletions);
    if (additions !== null || deletions !== null) {
      return {
        additions: asNonNegInt(additions),
        deletions: asNonNegInt(deletions),
      };
    }
  }

  const filediff = pick(part, "state.metadata.metadata.filediff", "state.metadata.filediff");
  if (filediff && typeof filediff === "object") {
    const fd = filediff as JsonObject;
    const additions = asNumber(fd.additions);
    const deletions = asNumber(fd.deletions);
    if (additions !== null || deletions !== null) {
      return {
        additions: asNonNegInt(additions),
        deletions: asNonNegInt(deletions),
      };
    }
  }

  const diffText = asString(pick(part, "state.metadata.metadata.diff", "state.metadata.diff"));
  if (diffText) {
    let additions = 0;
    let deletions = 0;
    for (const line of diffText.split(/\r?\n/)) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }
    return { additions, deletions };
  }

  return null;
}

function countOutputItems(output: string | null, emptyPatterns: RegExp[]): number {
  if (!output) return 0;
  const trimmed = output.trim();
  if (!trimmed) return 0;
  if (emptyPatterns.some((re) => re.test(trimmed))) return 0;
  return trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^\(\d+ more|\.\.\.\s*\d+/.test(l) && !/^Found \d+ /i.test(l)).length;
}

function formatToolEvent(part: JsonObject, repoDir: string): FormattedLogLine[] {
  const status = asString(pick(part, "state.status")) ?? "completed";
  if (status === "pending" || status === "running") {
    return [];
  }

  const rawTool = asString(pick(part, "tool", "name")) ?? "tool";
  const tool = rawTool.trim().toLowerCase();
  const input = (pick(part, "state.input", "input") ?? {}) as JsonObject;
  const output = asString(pick(part, "state.output", "output"));
  const stateError = asString(pick(part, "state.error", "error"));
  const title = asString(pick(part, "state.title", "title"));
  const dur = formatDurationMs(extractDurationMs(part));
  const isError = status === "error";
  const errLine = firstMeaningfulLine(stateError) ?? firstMeaningfulLine(output);

  switch (tool) {
    case "read": {
      const target = relativizeRepoPath(
        asString(pick(input, "filePath", "file_path", "path")) ?? title,
        repoDir,
      );
      if (isError) {
        return [{ text: `✗ Read ${target}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      const offset = asNumber(input.offset);
      const limit = asNumber(input.limit);
      let rangeSuffix = "";
      if (offset !== null && limit !== null && offset >= 0 && limit > 0) {
        const start = Math.trunc(offset);
        const end = start + Math.trunc(limit) - 1;
        rangeSuffix = ` (lines ${start}-${end})`;
      } else if (offset !== null && offset >= 0) {
        rangeSuffix = ` (from line ${Math.trunc(offset)})`;
      } else if (limit !== null && limit > 0) {
        rangeSuffix = ` (lines 1-${Math.trunc(limit)})`;
      }
      return [{ text: `Read ${target}${rangeSuffix}`, stream: "stdout" }];
    }

    case "edit": {
      const target = relativizeRepoPath(
        asString(pick(input, "filePath", "file_path", "path")) ?? title,
        repoDir,
      );
      if (isError) {
        return [{ text: `✗ Edit ${target}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      const counts = extractEditDiffCounts(part);
      if (counts) {
        return [{ text: `Edit ${target} (+${counts.additions}/-${counts.deletions})`, stream: "stdout" }];
      }
      const summary = firstMeaningfulLine(output, 100);
      return [{ text: `Edit ${target}${summary ? ` (${summary})` : ""}`, stream: "stdout" }];
    }

    case "write": {
      const target = relativizeRepoPath(
        asString(pick(input, "filePath", "file_path", "path")) ?? title,
        repoDir,
      );
      if (isError) {
        return [{ text: `✗ Write ${target}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      const content = asString(input.content);
      const metaLines = asNumber(pick(part, "state.metadata.metadata.lines", "state.metadata.lines"));
      const lineCount =
        metaLines !== null
          ? asNonNegInt(metaLines)
          : content !== null
            ? content === ""
              ? 0
              : content.split(/\r?\n/).length
            : null;
      const suffix =
        lineCount !== null ? ` (${lineCount} ${lineCount === 1 ? "line" : "lines"})` : "";
      return [{ text: `Write ${target}${suffix}`, stream: "stdout" }];
    }

    case "bash":
    case "shell": {
      const rawCmd = asString(pick(input, "command", "cmd")) ?? title ?? "";
      const cmd = collapseWhitespace(rawCmd, 180) || "(shell)";
      const rawExit = pick(
        part,
        "state.metadata.metadata.exit",
        "state.metadata.exit",
        "state.metadata.exitCode",
        "state.metadata.metadata.exitCode",
      );
      const exitCode = typeof rawExit === "number" && Number.isFinite(rawExit) ? Math.trunc(rawExit) : isError ? 1 : 0;

      if (!isError && exitCode === 0) {
        return [{ text: `$ ${cmd}${dur ? ` (${dur})` : ""}`, stream: "stdout" }];
      }
      const metaSuffix = [ `exit ${exitCode}`, dur ].filter(Boolean).join(", ");
      return [{ text: `✗ $ ${cmd} (${metaSuffix})${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
    }

    case "glob": {
      const pattern = asString(input.pattern) ?? "*";
      const dir = relativizeRepoPath(asString(pick(input, "path", "dir")) ?? ".", repoDir);
      if (isError) {
        return [{ text: `✗ Glob ${pattern} in ${dir}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      const metaCount = asNumber(pick(part, "state.metadata.metadata.count", "state.metadata.count"));
      const count = metaCount !== null ? asNonNegInt(metaCount) : countOutputItems(output, [/^No files found/i]);
      return [{ text: `Glob ${pattern} in ${dir} (${count} ${count === 1 ? "file" : "files"})`, stream: "stdout" }];
    }

    case "grep": {
      const pattern = asString(input.pattern) ?? "";
      const dir = relativizeRepoPath(asString(pick(input, "path", "dir", "include")) ?? ".", repoDir);
      if (isError) {
        return [{ text: `✗ Grep "${pattern}" in ${dir}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      const metaMatches = asNumber(
        pick(part, "state.metadata.metadata.matches", "state.metadata.matches", "state.metadata.count"),
      );
      const count =
        metaMatches !== null
          ? asNonNegInt(metaMatches)
          : countOutputItems(output, [/^No matches found/i, /^Found 0 matches/i]);
      return [
        {
          text: `Grep "${collapseWhitespace(pattern, 80)}" in ${dir} (${count} ${count === 1 ? "match" : "matches"})`,
          stream: "stdout",
        },
      ];
    }

    case "task": {
      const desc = collapseWhitespace(
        asString(pick(input, "description")) ?? title ?? asString(pick(input, "prompt")) ?? "subagent",
        160,
      );
      if (isError) {
        return [{ text: `✗ Subagent: ${desc}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      return [{ text: `Subagent: ${desc}`, stream: "stdout" }];
    }

    default: {
      const summarySource =
        title ??
        asString(pick(input, "url", "filePath", "file_path", "path", "pattern", "query")) ??
        "";
      const summary = summarySource ? relativizeRepoPath(summarySource, repoDir) : "";
      const label = summary ? `Tool ${rawTool}(${collapseWhitespace(summary, 100)})` : `Tool ${rawTool}`;
      if (isError) {
        return [{ text: `✗ ${label}${errLine ? ` — ${errLine}` : ""}`, stream: "stdout" }];
      }
      return [{ text: label, stream: "stdout" }];
    }
  }
}

function extractErrorMessage(event: JsonObject): string {
  const candidate = pick(
    event,
    "error.data.message",
    "error.message",
    "properties.error.data.message",
    "properties.error.message",
    "message",
    "error",
    "properties.error",
  );
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    return candidate.trim();
  }
  if (candidate && typeof candidate === "object") {
    return JSON.stringify(candidate);
  }
  return "Unknown OpenCode error";
}

/**
 * Formats a parsed OpenCode JSONL event into concise human-readable log lines
 * and extracts structured token/cost usage from `step_finish` events.
 */
export function formatOpenCodeEvent(event: JsonObject, repoDir: string): FormattedEventResult {
  const rawPart = pick(event, "part", "properties.part");
  const part =
    rawPart !== null && rawPart !== undefined && typeof rawPart === "object"
      ? (rawPart as JsonObject)
      : event;
  const type = asString(part.type) ?? asString(event.type);
  if (!type) return { lines: [], stepUsage: null };

  switch (type) {
    case "step-start":
    case "step_start":
      return { lines: [], stepUsage: null };

    case "step-finish":
    case "step_finish":
      return { lines: [], stepUsage: extractStepUsage(event, part) };

    case "tool":
    case "tool_use":
    case "tool-invocation":
      return { lines: formatToolEvent(part, repoDir), stepUsage: null };

    case "reasoning": {
      const text = asString(part.text) ?? asString(event.text);
      if (!text || text.trim().length === 0) {
        return { lines: [], stepUsage: null };
      }
      const cleaned = text.trim();
      return {
        lines: [{ text: `Thinking: ${cleaned}`, stream: "stdout" }],
        stepUsage: null,
      };
    }

    case "text": {
      const text = asString(part.text) ?? asString(event.text);
      if (!text || text.trim().length === 0) {
        return { lines: [], stepUsage: null };
      }
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
        .map((l): FormattedLogLine => ({ text: l, stream: "stdout" }));
      return { lines, stepUsage: null };
    }

    case "error": {
      const msg = extractErrorMessage(event);
      return {
        lines: [{ text: `✗ Error: ${msg}`, stream: "stderr" }],
        stepUsage: null,
      };
    }

    default:
      return { lines: [], stepUsage: null };
  }
}

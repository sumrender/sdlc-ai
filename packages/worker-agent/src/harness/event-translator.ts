import path from "node:path";
import type { WorkerLogStream } from "@sdlc-ai/shared";
import { relativizeRepoPath, type StepUsage } from "./event-formatter.js";
import {
  asNonNegInt,
  asNumber,
  asObject,
  asString,
  type JsonObject,
  type SecretScrubber,
} from "./shared.js";
import type { HarnessRunOptions } from "./types.js";

export function parseStepUsageFromData(data: JsonObject): StepUsage | null {
  const tokens = asObject(data.tokens);
  const cost = asNumber(data.cost);
  if (!tokens && cost === null) return null;
  const cache = asObject(tokens?.cache);
  return {
    inputTokens: asNonNegInt(tokens?.input),
    outputTokens: asNonNegInt(tokens?.output),
    reasoningTokens: asNonNegInt(tokens?.reasoning),
    cacheReadTokens: asNonNegInt(cache?.read),
    cacheWriteTokens: asNonNegInt(cache?.write),
    costUsd: cost !== null && cost >= 0 ? cost : null,
  };
}

export function formatToolSummaryLine(
  toolName: string,
  input: JsonObject | undefined,
  repoDir: string,
  durationMs: number | null,
  errorMsg: string | null,
): { text: string; stream: WorkerLogStream } {
  const name = toolName || "tool";
  const dur =
    durationMs !== null
      ? ` (${durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`})`
      : "";
  const rawTarget =
    asString(input?.command) ??
    asString(input?.filePath) ??
    asString(input?.path) ??
    asString(input?.pattern) ??
    asString(input?.url) ??
    "";
  const target =
    name === "bash" || name === "shell"
      ? rawTarget.replace(/\s+/g, " ").trim().slice(0, 120)
      : rawTarget
        ? relativizeRepoPath(rawTarget, repoDir)
        : "";
  const subject = target ? ` ${target}` : "";
  if (errorMsg) {
    const cleanErr = errorMsg.replace(/\s+/g, " ").trim().slice(0, 200);
    return { text: `[tool] ${name}${subject} failed${dur}: ${cleanErr}`, stream: "stderr" };
  }
  return { text: `[tool] ${name}${subject}${dur}`, stream: "stdout" };
}

export interface OpenCodeEventTranslatorOptions {
  repoDir: string;
  scrubber: SecretScrubber;
  onLine: HarnessRunOptions["onLine"];
  onChatEvent?: HarnessRunOptions["onChatEvent"];
  onStepUsage: (usage: StepUsage) => void;
  onPermissionAsked: (requestId: string) => void;
  onExecutionSucceeded: () => void;
  onExecutionInterrupted: () => void;
  onExecutionFailed: () => void;
}

/**
 * Translates raw `opencode serve` SSE session events into line logs,
 * structured chat events, token usage records, and terminal lifecycle callbacks.
 */
export class OpenCodeEventTranslator {
  private readonly resolvedRepo: string;
  private readonly scrubber: SecretScrubber;
  private readonly onLine: HarnessRunOptions["onLine"];
  private readonly onChatEvent?: HarnessRunOptions["onChatEvent"];
  private readonly onStepUsage: (usage: StepUsage) => void;
  private readonly onPermissionAsked: (requestId: string) => void;
  private readonly onExecutionSucceeded: () => void;
  private readonly onExecutionInterrupted: () => void;
  private readonly onExecutionFailed: () => void;

  private readonly textBuffers = new Map<string, string>();
  private readonly completedTextParts = new Map<string, string>();
  private readonly reasoningBuffers = new Map<string, string>();
  private readonly toolCalls = new Map<string, { name: string; input?: JsonObject; startedAt?: number }>();
  private readonly seenStepIds = new Set<string>();

  constructor(options: OpenCodeEventTranslatorOptions) {
    this.resolvedRepo = path.resolve(options.repoDir);
    this.scrubber = options.scrubber;
    this.onLine = options.onLine;
    this.onChatEvent = options.onChatEvent;
    this.onStepUsage = options.onStepUsage;
    this.onPermissionAsked = options.onPermissionAsked;
    this.onExecutionSucceeded = options.onExecutionSucceeded;
    this.onExecutionInterrupted = options.onExecutionInterrupted;
    this.onExecutionFailed = options.onExecutionFailed;
  }

  hasCompletedText(): boolean {
    return this.completedTextParts.size > 0;
  }

  getStreamedText(): string {
    return [...this.completedTextParts.values()].join("\n").trim();
  }

  flush(): void {
    for (const key of [...this.textBuffers.keys()]) {
      this.flushTextKey(key);
    }
  }

  private emitCompletedLines(key: string, chunk: string): void {
    const prev = this.textBuffers.get(key) ?? "";
    const combined = prev + chunk;
    const lines = combined.split(/\r?\n/);
    const remainder = lines.pop() ?? "";
    this.textBuffers.set(key, remainder);
    for (const l of lines) {
      const trimmedEnd = l.trimEnd();
      if (trimmedEnd.trim().length > 0) {
        this.onLine(this.scrubber.scrub(trimmedEnd), "stdout");
      }
    }
  }

  private flushTextKey(key: string): void {
    const rem = this.textBuffers.get(key);
    this.textBuffers.delete(key);
    if (rem && rem.trim().length > 0) {
      this.onLine(this.scrubber.scrub(rem.trimEnd()), "stdout");
    }
  }

  handleEvent(event: JsonObject): void {
    const type = asString(event.type) ?? "";
    const data = asObject(event.data) ?? {};
    const msgId = asString(data.assistantMessageID) ?? "msg";
    const ordinal = typeof data.ordinal === "number" ? String(data.ordinal) : "0";
    const partKey = `${msgId}:${ordinal}`;

    if (type === "session.text.delta") {
      const delta = asString(data.delta);
      if (delta) {
        this.emitCompletedLines(partKey, delta);
        const nextFull = `${this.completedTextParts.get(partKey) ?? ""}${delta}`;
        this.completedTextParts.set(partKey, nextFull);
        this.onChatEvent?.({
          itemKey: `text:${partKey}`,
          kind: "assistant",
          role: "assistant",
          text: this.scrubber.scrub(nextFull),
        });
      }
      return;
    }

    if (type === "session.text.ended") {
      const full = asString(data.text);
      if (full !== null && !this.completedTextParts.has(partKey)) {
        this.emitCompletedLines(partKey, full);
      }
      if (full !== null) {
        this.completedTextParts.set(partKey, full);
        if (full.trim().length > 0) {
          this.onChatEvent?.({
            itemKey: `text:${partKey}`,
            kind: "assistant",
            role: "assistant",
            text: this.scrubber.scrub(full),
          });
        }
      }
      this.flushTextKey(partKey);
      return;
    }

    if (type === "session.reasoning.delta") {
      const delta = asString(data.delta);
      if (delta) {
        const nextReasoning = `${this.reasoningBuffers.get(partKey) ?? ""}${delta}`;
        this.reasoningBuffers.set(partKey, nextReasoning);
        if (nextReasoning.trim().length > 0) {
          this.onChatEvent?.({
            itemKey: `thinking:${partKey}`,
            kind: "thinking",
            role: "assistant",
            text: this.scrubber.scrub(nextReasoning.trim()),
          });
        }
      }
      return;
    }

    if (type === "session.reasoning.ended") {
      const full = asString(data.text) ?? this.reasoningBuffers.get(partKey) ?? "";
      this.reasoningBuffers.delete(partKey);
      const cleaned = full.trim();
      if (cleaned.length > 0) {
        this.onLine(this.scrubber.scrub(`Thinking: ${cleaned}`), "stdout");
        this.onChatEvent?.({
          itemKey: `thinking:${partKey}`,
          kind: "thinking",
          role: "assistant",
          text: this.scrubber.scrub(cleaned),
        });
      }
      return;
    }

    if (type === "session.tool.input.started") {
      const id = asString(data.id);
      const name = asString(data.name) ?? "tool";
      if (id) {
        this.toolCalls.set(id, { name, startedAt: Date.now() });
        this.onChatEvent?.({
          itemKey: `tool:${id}`,
          kind: "tool",
          role: "assistant",
          text: `Tool ${name}`,
          toolName: name,
          toolStatus: "running",
        });
      }
      return;
    }

    if (type === "session.tool.called") {
      const id = asString(data.id);
      const input = asObject(data.input) ?? undefined;
      if (id) {
        const prev = this.toolCalls.get(id) ?? { name: asString(data.name) ?? "tool", startedAt: Date.now() };
        this.toolCalls.set(id, { ...prev, input });
        const runningSummary = formatToolSummaryLine(prev.name, input, this.resolvedRepo, null, null);
        this.onChatEvent?.({
          itemKey: `tool:${id}`,
          kind: "tool",
          role: "assistant",
          text: this.scrubber.scrub(runningSummary.text),
          toolName: prev.name,
          toolStatus: "running",
          toolInput: input ? (this.scrubber.scrubValue(input) as Record<string, unknown>) : null,
        });
      }
      return;
    }

    if (type === "session.tool.success" || type === "session.tool.failed") {
      const id = asString(data.id);
      const info = id ? this.toolCalls.get(id) : undefined;
      if (id) this.toolCalls.delete(id);
      const dur = info?.startedAt ? Date.now() - info.startedAt : null;
      const errObj = asObject(data.error);
      const errMsg =
        type === "session.tool.failed"
          ? (asString(errObj?.message) ?? asString(data.error) ?? "tool failed")
          : null;
      const toolName = info?.name ?? asString(data.name) ?? "tool";
      const toolInput = info?.input ?? asObject(data.input) ?? undefined;
      const formatted = formatToolSummaryLine(toolName, toolInput, this.resolvedRepo, dur, errMsg);
      this.onLine(this.scrubber.scrub(formatted.text), formatted.stream);
      const rawOut = asString(data.output) ?? asString(asObject(data.metadata)?.diff) ?? errMsg;
      this.onChatEvent?.({
        itemKey: id ? `tool:${id}` : null,
        kind: "tool",
        role: "assistant",
        text: this.scrubber.scrub(formatted.text),
        toolName,
        toolStatus: type === "session.tool.failed" ? "failed" : "completed",
        toolInput: toolInput ? (this.scrubber.scrubValue(toolInput) as Record<string, unknown>) : null,
        toolOutput: this.scrubber.capOutput(rawOut),
        durationMs: dur !== null ? Math.max(0, Math.round(dur)) : null,
      });
      return;
    }

    if (type === "session.step.ended") {
      if (!this.seenStepIds.has(msgId)) {
        this.seenStepIds.add(msgId);
        const usage = parseStepUsageFromData(data);
        if (usage) this.onStepUsage(usage);
      }
      return;
    }

    if (type === "permission.asked") {
      const reqId = asString(data.id) ?? asString(data.requestID);
      if (reqId) {
        this.onPermissionAsked(reqId);
      }
      return;
    }

    if (type === "session.execution.succeeded") {
      this.onExecutionSucceeded();
      return;
    }

    if (type === "session.execution.interrupted") {
      this.onExecutionInterrupted();
      return;
    }

    if (type === "session.execution.failed") {
      const errObj = asObject(data.error);
      const errMsg = asString(errObj?.message) ?? asString(data.message) ?? "OpenCode execution failed";
      this.onLine(this.scrubber.scrub(`[stderr] ${errMsg}`), "stderr");
      this.onChatEvent?.({
        kind: "error",
        role: "system",
        text: this.scrubber.scrub(errMsg),
      });
      this.onExecutionFailed();
    }
  }
}

import zlib from "node:zlib";

export interface ProxyUsageDelta {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const MAX_JSON_INSPECT_BYTES = 512 * 1024;
const MAX_SSE_LINE_CHARS = 256 * 1024;
// Providers emit the usage block at the end of non-streamed JSON bodies, so for
// bodies too large to buffer we keep only this much trailing text and scan it.
const JSON_TAIL_CHARS = 64 * 1024;

/**
 * Why a proxied LLM response could not be fully metered:
 * - `aborted`: the stream was cancelled or errored before its final chunk.
 * - `no_usage_reported`: the response completed without any usage block.
 * - `body_too_large`: a non-streamed body exceeded the inspection budget and
 *   no usage block could be recovered from its tail.
 */
export type UsageGapReason = "aborted" | "no_usage_reported" | "body_too_large";

export interface UsageGap {
  reason: UsageGapReason;
  /** Tokens seen before the gap (already delivered through `onUsage` when non-zero). */
  partial: ProxyUsageDelta;
  responseBytes: number;
  streamed: boolean;
}

export interface TapLlmUsageOptions {
  /** Called when usage is missing or incomplete, so the gap is recorded instead of silently dropped. */
  onGap?: (gap: UsageGap) => void | Promise<void>;
}

type JsonObject = Record<string, unknown>;

function isObj(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function emptyDelta(): ProxyUsageDelta {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function mergeMax(acc: ProxyUsageDelta, next: ProxyUsageDelta): void {
  acc.inputTokens = Math.max(acc.inputTokens, next.inputTokens);
  acc.outputTokens = Math.max(acc.outputTokens, next.outputTokens);
  acc.reasoningTokens = Math.max(acc.reasoningTokens, next.reasoningTokens);
  acc.cacheReadTokens = Math.max(acc.cacheReadTokens, next.cacheReadTokens);
  acc.cacheWriteTokens = Math.max(acc.cacheWriteTokens, next.cacheWriteTokens);
}

function hasAnyTokens(delta: ProxyUsageDelta): boolean {
  return (
    delta.inputTokens > 0 ||
    delta.outputTokens > 0 ||
    delta.reasoningTokens > 0 ||
    delta.cacheReadTokens > 0 ||
    delta.cacheWriteTokens > 0
  );
}

function extractUsageFromObject(obj: JsonObject, target: ProxyUsageDelta): void {
  // 1. Anthropic SSE: message_start -> message.usage
  if (obj.type === "message_start" && isObj(obj.message) && isObj(obj.message.usage)) {
    const u = obj.message.usage;
    mergeMax(target, {
      inputTokens: asNonNegInt(u.input_tokens),
      outputTokens: asNonNegInt(u.output_tokens),
      reasoningTokens: 0,
      cacheReadTokens: asNonNegInt(u.cache_read_input_tokens),
      cacheWriteTokens: asNonNegInt(u.cache_creation_input_tokens),
    });
    return;
  }

  // 2. Anthropic SSE: message_delta -> usage (may only include output_tokens, or also input/cache)
  if (obj.type === "message_delta" && isObj(obj.usage)) {
    const u = obj.usage;
    mergeMax(target, {
      inputTokens: asNonNegInt(u.input_tokens),
      outputTokens: asNonNegInt(u.output_tokens),
      reasoningTokens: 0,
      cacheReadTokens: asNonNegInt(u.cache_read_input_tokens),
      cacheWriteTokens: asNonNegInt(u.cache_creation_input_tokens),
    });
    return;
  }

  // 3. OpenAI Responses API SSE: response.completed -> response.usage
  if (isObj(obj.response) && isObj(obj.response.usage)) {
    extractUsageBlock(obj.response.usage, target);
    return;
  }

  // 4. OpenAI Chat Completions / Anthropic non-streaming / Responses API: top-level usage
  if (isObj(obj.usage)) {
    extractUsageBlock(obj.usage, target);
    return;
  }

  // 5. Gemini API: usageMetadata (top-level or wrapped in response)
  const meta = isObj(obj.usageMetadata)
    ? obj.usageMetadata
    : isObj(obj.response) && isObj(obj.response.usageMetadata)
      ? obj.response.usageMetadata
      : null;
  if (meta) {
    mergeMax(target, {
      inputTokens: asNonNegInt(meta.promptTokenCount),
      outputTokens: asNonNegInt(meta.candidatesTokenCount),
      reasoningTokens: asNonNegInt(meta.thoughtsTokenCount),
      cacheReadTokens: asNonNegInt(meta.cachedContentTokenCount),
      cacheWriteTokens: 0,
    });
  }
}

function extractUsageFromParsed(parsed: unknown, target: ProxyUsageDelta): void {
  if (isObj(parsed)) {
    extractUsageFromObject(parsed, target);
    return;
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (isObj(item)) {
        extractUsageFromObject(item, target);
      }
    }
  }
}

function extractUsageBlock(u: JsonObject, target: ProxyUsageDelta): void {
  // Anthropic non-streaming uses input_tokens + output_tokens + cache_read_input_tokens + cache_creation_input_tokens
  // OpenAI Chat uses prompt_tokens + completion_tokens + prompt_tokens_details.cached_tokens + completion_tokens_details.reasoning_tokens
  // OpenAI Responses uses input_tokens + output_tokens + input_tokens_details.cached_tokens + output_tokens_details.reasoning_tokens
  const inputTokens = asNonNegInt(u.input_tokens ?? u.prompt_tokens);
  const outputTokens = asNonNegInt(u.output_tokens ?? u.completion_tokens);

  const promptDetails = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : isObj(u.input_tokens_details) ? u.input_tokens_details : null;
  const completionDetails = isObj(u.completion_tokens_details)
    ? u.completion_tokens_details
    : isObj(u.output_tokens_details)
      ? u.output_tokens_details
      : null;

  const reasoningTokens = asNonNegInt(
    completionDetails?.reasoning_tokens ?? u.reasoning_tokens ?? u.reasoning,
  );
  const cacheReadTokens = asNonNegInt(
    u.cache_read_input_tokens ?? promptDetails?.cached_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens,
  );
  const cacheWriteTokens = asNonNegInt(u.cache_creation_input_tokens ?? promptDetails?.cache_creation_tokens);

  mergeMax(target, {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
  });
}

function findJsonObjectEnd(text: string, openIdx: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Recovers the trailing usage block from the tail of a JSON body that was too
 * large to buffer. Keys inside string values are escaped (`\"usage\"`), so a
 * bare `"usage":` match is always a real object key.
 */
function extractUsageFromJsonTail(tail: string, target: ProxyUsageDelta): boolean {
  const keyRe = /"(usage|usageMetadata)"\s*:\s*\{/g;
  let last: { key: string; openIdx: number } | null = null;
  for (let m = keyRe.exec(tail); m !== null; m = keyRe.exec(tail)) {
    last = { key: m[1] ?? "usage", openIdx: m.index + m[0].length - 1 };
  }
  if (!last) return false;
  const endIdx = findJsonObjectEnd(tail, last.openIdx);
  if (endIdx < 0) return false;
  try {
    const block: unknown = JSON.parse(tail.slice(last.openIdx, endIdx + 1));
    if (!isObj(block)) return false;
    const before = { ...target };
    extractUsageFromObject({ [last.key]: block }, target);
    return hasAnyTokens(target) || hasAnyTokens(before);
  } catch {
    return false;
  }
}

/**
 * Detects OpenAI-style streamed chat/completions requests that did not ask for
 * a usage chunk and returns the body with `stream_options.include_usage` added.
 * Without it the upstream never reports token usage for the stream. The option
 * is inserted textually (no re-serialization), and only when the client did
 * not set `stream_options` at all. Returns `null` when nothing should change.
 */
export function withStreamUsageRequested(bodyText: string): string | null {
  const openIdx = bodyText.indexOf("{");
  if (openIdx < 0 || bodyText.slice(0, openIdx).trim() !== "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (!isObj(parsed) || parsed.stream !== true || "stream_options" in parsed) return null;
  return `${bodyText.slice(0, openIdx + 1)}"stream_options":{"include_usage":true},${bodyText.slice(openIdx + 1)}`;
}

/**
 * Zero-copy response stream tap for `/internal/proxy/llm/:provider/*`.
 * Forwards upstream bytes immediately without buffering or throwing, while
 * extracting Anthropic / OpenAI / Gemini token usage and invoking `onUsage`.
 */
export function tapLlmUsageStream(
  body: ReadableStream<Uint8Array> | null,
  contentTypeHeader: string | null,
  onUsage: (delta: ProxyUsageDelta) => void | Promise<void>,
  options: TapLlmUsageOptions = {},
): ReadableStream<Uint8Array> | null {
  if (!body) return null;

  const contentType = (contentTypeHeader ?? "").toLowerCase();
  const isSse = contentType.includes("text/event-stream");
  const isJson = contentType.includes("application/json");
  if (!isSse && !isJson) {
    return body;
  }
  let responseBytes = 0;
  let jsonTail = "";

  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const delta = emptyDelta();
  let ssePending = "";
  let jsonBuf = "";
  let jsonOverflow = false;
  let flushed = false;
  let chunkIndex = 0;
  let pendingMagicByte: number | null = null;
  let isGzipped = false;
  let gzipOverflow = false;
  let gzipBytes = 0;
  const gzipChunks: Uint8Array[] = [];

  const processSseLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]" || (!payload.startsWith("{") && !payload.startsWith("["))) return;
    try {
      const parsed: unknown = JSON.parse(payload);
      extractUsageFromParsed(parsed, delta);
    } catch {
      // Ignore partial or non-JSON SSE data payloads.
    }
  };

  const inspectDecodedText = (text: string): void => {
    if (!text) return;
    if (isSse) {
      ssePending += text;
      let nlIdx: number;
      while ((nlIdx = ssePending.indexOf("\n")) >= 0) {
        const line = ssePending.slice(0, nlIdx);
        ssePending = ssePending.slice(nlIdx + 1);
        processSseLine(line);
      }
      if (ssePending.length > MAX_SSE_LINE_CHARS) {
        ssePending = ssePending.slice(-MAX_SSE_LINE_CHARS);
      }
    } else if (!jsonOverflow) {
      if (jsonBuf.length + text.length > MAX_JSON_INSPECT_BYTES) {
        jsonOverflow = true;
        jsonTail = (jsonBuf + text).slice(-JSON_TAIL_CHARS);
        jsonBuf = "";
      } else {
        jsonBuf += text;
      }
    } else {
      jsonTail = (jsonTail + text).slice(-JSON_TAIL_CHARS);
    }
  };

  const inspectChunk = (chunk: Uint8Array): void => {
    try {
      if (chunk.length === 0) return;

      if (chunkIndex === 0) {
        chunkIndex = 1;
        if (chunk.length === 1 && chunk[0] === 0x1f) {
          pendingMagicByte = 0x1f;
          return;
        }
        if (chunk.length >= 2 && chunk[0] === 0x1f && chunk[1] === 0x8b) {
          isGzipped = true;
        }
      } else if (pendingMagicByte !== null) {
        const firstByte = pendingMagicByte;
        pendingMagicByte = null;
        if (chunk[0] === 0x8b) {
          isGzipped = true;
          gzipChunks.push(new Uint8Array([firstByte]));
          gzipBytes += 1;
        } else {
          inspectDecodedText(decoder.decode(new Uint8Array([firstByte]), { stream: true }));
        }
      }

      if (isGzipped) {
        if (!gzipOverflow) {
          if (gzipBytes + chunk.byteLength > MAX_JSON_INSPECT_BYTES) {
            gzipOverflow = true;
            gzipChunks.length = 0;
          } else {
            gzipChunks.push(chunk);
            gzipBytes += chunk.byteLength;
          }
        }
        return;
      }

      inspectDecodedText(decoder.decode(chunk, { stream: true }));
    } catch {
      // Never let usage tapping affect response streaming.
    }
  };

  const finalizeTextInspection = (tail: string): void => {
    if (isSse) {
      if (tail) inspectDecodedText(tail);
      if (ssePending.trim()) processSseLine(ssePending);
    } else if (!jsonOverflow) {
      if (tail) jsonBuf += tail;
      const trimmed = jsonBuf.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const parsed: unknown = JSON.parse(trimmed);
        extractUsageFromParsed(parsed, delta);
      }
    } else {
      if (tail) jsonTail = (jsonTail + tail).slice(-JSON_TAIL_CHARS);
      if (extractUsageFromJsonTail(jsonTail, delta)) {
        recoveredFromTail = true;
      }
    }
  };

  let recoveredFromTail = false;

  const finalizeAndEmit = (completed: boolean): void => {
    if (flushed) return;
    flushed = true;
    try {
      if (pendingMagicByte !== null) {
        const b = pendingMagicByte;
        pendingMagicByte = null;
        inspectDecodedText(decoder.decode(new Uint8Array([b]), { stream: true }));
      }
      if (isGzipped) {
        if (!gzipOverflow && gzipChunks.length > 0) {
          const decompressed = zlib.gunzipSync(Buffer.concat(gzipChunks), {
            maxOutputLength: MAX_JSON_INSPECT_BYTES * 4,
          });
          gzipChunks.length = 0;
          inspectDecodedText(decompressed.toString("utf8"));
          finalizeTextInspection("");
        }
      } else {
        finalizeTextInspection(decoder.decode());
      }
    } catch {
      // Ignore parse or decompression errors on truncated/corrupt upstream payloads.
    }
    const metered = hasAnyTokens(delta);
    if (metered) {
      void Promise.resolve()
        .then(() => onUsage(delta))
        .catch(() => undefined);
    }

    // Record what could not be metered instead of dropping it silently.
    let gapReason: UsageGapReason | null = null;
    if (!completed) {
      gapReason = "aborted";
    } else if (!metered) {
      const overflowed = (jsonOverflow && !recoveredFromTail) || gzipOverflow;
      gapReason = overflowed ? "body_too_large" : "no_usage_reported";
    }
    if (gapReason && options.onGap) {
      const gap: UsageGap = {
        reason: gapReason,
        partial: { ...delta },
        responseBytes,
        streamed: isSse,
      };
      const onGap = options.onGap;
      void Promise.resolve()
        .then(() => onGap(gap))
        .catch(() => undefined);
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        // Upstream died mid-stream: keep whatever usage was already observed.
        finalizeAndEmit(false);
        throw err;
      }
      if (result.done) {
        finalizeAndEmit(true);
        controller.close();
        return;
      }
      if (result.value) {
        responseBytes += result.value.byteLength;
        controller.enqueue(result.value);
        inspectChunk(result.value);
      }
    },
    async cancel(reason) {
      finalizeAndEmit(false);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

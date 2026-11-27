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

/**
 * Zero-copy response stream tap for `/internal/proxy/llm/:provider/*`.
 * Forwards upstream bytes immediately without buffering or throwing, while
 * extracting Anthropic / OpenAI / Gemini token usage and invoking `onUsage`.
 */
export function tapLlmUsageStream(
  body: ReadableStream<Uint8Array> | null,
  contentTypeHeader: string | null,
  onUsage: (delta: ProxyUsageDelta) => void | Promise<void>,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;

  const contentType = (contentTypeHeader ?? "").toLowerCase();
  const isSse = contentType.includes("text/event-stream");
  const isJson = contentType.includes("application/json");
  if (!isSse && !isJson) {
    return body;
  }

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
        jsonBuf = "";
      } else {
        jsonBuf += text;
      }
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
    }
  };

  const finalizeAndEmit = (): void => {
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
    if (hasAnyTokens(delta)) {
      void Promise.resolve(onUsage(delta)).catch(() => undefined);
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        finalizeAndEmit();
        controller.close();
        return;
      }
      if (value) {
        controller.enqueue(value);
        inspectChunk(value);
      }
    },
    async cancel(reason) {
      finalizeAndEmit();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

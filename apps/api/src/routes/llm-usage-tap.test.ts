import assert from "node:assert/strict";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { tapLlmUsageStream, type ProxyUsageDelta } from "./llm-usage-tap.js";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

describe("tapLlmUsageStream", () => {
  it("extracts Anthropic message_start + message_delta SSE usage without altering stream bytes", async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_creation_input_tokens":150,"cache_read_input_tokens":800,"output_tokens":1}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"Hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":95}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const deltas: ProxyUsageDelta[] = [];
    const tapped = tapLlmUsageStream(streamFromChunks(sse), "text/event-stream", (d) => {
      deltas.push(d);
    });
    assert.ok(tapped);
    const out = await readStreamText(tapped);
    assert.equal(out, sse.join(""));
    assert.deepEqual(deltas, [
      {
        inputTokens: 1200,
        outputTokens: 95,
        reasoningTokens: 0,
        cacheReadTokens: 800,
        cacheWriteTokens: 150,
      },
    ]);
  });

  it("extracts OpenAI Chat Completions SSE usage including cached and reasoning tokens", async () => {
    const sse = [
      'data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"1","choices":[],"usage":{"prompt_tokens":450,"completion_tokens":120,"prompt_tokens_details":{"cached_tokens":200},"completion_tokens_details":{"reasoning_tokens":30}}}\n\n',
      "data: [DONE]\n\n",
    ];
    const deltas: ProxyUsageDelta[] = [];
    const tapped = tapLlmUsageStream(streamFromChunks(sse), "text/event-stream; charset=utf-8", (d) => {
      deltas.push(d);
    });
    assert.ok(tapped);
    await readStreamText(tapped);
    assert.deepEqual(deltas, [
      {
        inputTokens: 450,
        outputTokens: 120,
        reasoningTokens: 30,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
      },
    ]);
  });

  it("extracts non-streaming JSON usage", async () => {
    const body = JSON.stringify({
      id: "msg_1",
      usage: { input_tokens: 300, output_tokens: 45, cache_read_input_tokens: 100 },
    });
    const deltas: ProxyUsageDelta[] = [];
    const tapped = tapLlmUsageStream(streamFromChunks([body.slice(0, 20), body.slice(20)]), "application/json", (d) => {
      deltas.push(d);
    });
    assert.ok(tapped);
    const out = await readStreamText(tapped);
    assert.equal(out, body);
    assert.deepEqual(deltas, [
      {
        inputTokens: 300,
        outputTokens: 45,
        reasoningTokens: 0,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
      },
    ]);
  });

  it("handles TCP chunk splits across SSE lines, trailing line in flush without newline, Gemini arrays, gzipped JSON, and bounds malformed streams", async () => {
    // 1. Split right inside SSE data line & omit trailing newline so flush() must parse it
    const sseFull =
      'data: {"id":"1","choices":[{"delta":{"content":"a"}}]}\n' +
      'data: {"id":"1","usage":{"prompt_tokens":90,"completion_tokens":35,"prompt_cache_hit_tokens":20}}';
    const splitChunks = [sseFull.slice(0, 12), sseFull.slice(12, 65), sseFull.slice(65)];
    const sseDeltas: ProxyUsageDelta[] = [];
    const tappedSse = tapLlmUsageStream(streamFromChunks(splitChunks), "text/event-stream", (d) => {
      sseDeltas.push(d);
    });
    assert.ok(tappedSse);
    assert.equal(await readStreamText(tappedSse), sseFull);
    assert.deepEqual(sseDeltas, [
      { inputTokens: 90, outputTokens: 35, reasoningTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 0 },
    ]);

    // 2. Gemini JSON array response
    const geminiJson = JSON.stringify([
      { candidates: [{ content: { parts: [{ text: "hi" }] } }] },
      { usageMetadata: { promptTokenCount: 210, candidatesTokenCount: 40, thoughtsTokenCount: 15, cachedContentTokenCount: 50 } },
    ]);
    const geminiDeltas: ProxyUsageDelta[] = [];
    const tappedGemini = tapLlmUsageStream(streamFromChunks([geminiJson]), "application/json", (d) => {
      geminiDeltas.push(d);
    });
    assert.ok(tappedGemini);
    await readStreamText(tappedGemini);
    assert.deepEqual(geminiDeltas, [
      { inputTokens: 210, outputTokens: 40, reasoningTokens: 15, cacheReadTokens: 50, cacheWriteTokens: 0 },
    ]);

    // 3. Gzipped JSON body split with 1-byte header boundary
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ usage: { input_tokens: 777, output_tokens: 88 } }), "utf8"));
    const gzStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(gz.subarray(0, 1)));
        controller.enqueue(new Uint8Array(gz.subarray(1)));
        controller.close();
      },
    });
    const gzDeltas: ProxyUsageDelta[] = [];
    const tappedGz = tapLlmUsageStream(gzStream, "application/json", (d) => {
      gzDeltas.push(d);
    });
    assert.ok(tappedGz);
    const reader = tappedGz.getReader();
    while (!(await reader.read()).done) {
      // drain
    }
    assert.deepEqual(gzDeltas, [
      { inputTokens: 777, outputTokens: 88, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);

    // 4. Oversized malformed non-JSON stream does not throw or emit bogus usage
    const hugeMalformed = "not-json-".repeat(80_000); // > 512KB
    const badDeltas: ProxyUsageDelta[] = [];
    const tappedBad = tapLlmUsageStream(streamFromChunks([hugeMalformed]), "application/json", (d) => {
      badDeltas.push(d);
    });
    assert.ok(tappedBad);
    const echoed = await readStreamText(tappedBad);
    assert.equal(echoed.length, hugeMalformed.length);
    assert.deepEqual(badDeltas, []);
  });
});

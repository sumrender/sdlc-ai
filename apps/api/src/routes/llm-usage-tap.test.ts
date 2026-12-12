import assert from "node:assert/strict";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import {
  tapLlmUsageStream,
  withStreamUsageRequested,
  type ProxyUsageDelta,
  type UsageGap,
} from "./llm-usage-tap.js";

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

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe("tapLlmUsageStream usage gaps", () => {
  it("reports a streamed response that finishes without any usage block instead of dropping it", async () => {
    const deltas: ProxyUsageDelta[] = [];
    const gaps: UsageGap[] = [];
    const tapped = tapLlmUsageStream(
      streamFromChunks([
        'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
      "text/event-stream",
      (d) => {
        deltas.push(d);
      },
      { onGap: (g) => void gaps.push(g) },
    );
    await readStreamText(tapped!);
    await settle();
    assert.equal(deltas.length, 0);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0]!.reason, "no_usage_reported");
    assert.equal(gaps[0]!.streamed, true);
    assert.ok(gaps[0]!.responseBytes > 0);
  });

  it("keeps partial usage and flags the gap when a stream is aborted before its final chunk", async () => {
    const enc = new TextEncoder();
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          enc.encode(
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":900,"output_tokens":1}}}\n\n',
          ),
        );
        // Never closes: the client goes away mid-stream.
      },
    });
    const deltas: ProxyUsageDelta[] = [];
    const gaps: UsageGap[] = [];
    const tapped = tapLlmUsageStream(upstream, "text/event-stream", (d) => void deltas.push({ ...d }), {
      onGap: (g) => void gaps.push(g),
    });
    const reader = tapped!.getReader();
    await reader.read();
    await reader.cancel("client disconnected");
    await settle();

    assert.equal(deltas.length, 1, "input tokens seen before the abort are still billed");
    assert.equal(deltas[0]!.inputTokens, 900);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0]!.reason, "aborted");
    assert.equal(gaps[0]!.partial.inputTokens, 900);
  });

  it("flags the gap when the upstream errors mid-stream", async () => {
    const enc = new TextEncoder();
    let pulls = 0;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
        } else {
          controller.error(new Error("socket hang up"));
        }
      },
    });
    const gaps: UsageGap[] = [];
    const tapped = tapLlmUsageStream(upstream, "text/event-stream", () => undefined, {
      onGap: (g) => void gaps.push(g),
    });
    await assert.rejects(readStreamText(tapped!), /socket hang up/);
    await settle();
    assert.deepEqual(
      gaps.map((g) => g.reason),
      ["aborted"],
    );
  });

  it("recovers usage from the tail of non-streamed JSON bodies larger than the 512 KiB inspection budget", async () => {
    // Content mentions a quoted "usage" key to prove escaped keys inside strings are not mistaken for the real block.
    const filler = 'He said \\"usage\\": {\\"prompt_tokens\\": 1} '.repeat(20_000);
    const body = `{"id":"big","choices":[{"message":{"content":"${filler}"}}],"usage":{"prompt_tokens":4321,"completion_tokens":987,"completion_tokens_details":{"reasoning_tokens":11}}}`;
    assert.ok(body.length > 600 * 1024);
    const chunks: string[] = [];
    for (let i = 0; i < body.length; i += 60_000) chunks.push(body.slice(i, i + 60_000));

    const deltas: ProxyUsageDelta[] = [];
    const gaps: UsageGap[] = [];
    const tapped = tapLlmUsageStream(streamFromChunks(chunks), "application/json", (d) => void deltas.push(d), {
      onGap: (g) => void gaps.push(g),
    });
    assert.equal(await readStreamText(tapped!), body, "bytes are forwarded unmodified");
    await settle();
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]!.inputTokens, 4321);
    assert.equal(deltas[0]!.outputTokens, 987);
    assert.equal(deltas[0]!.reasoningTokens, 11);
    assert.equal(gaps.length, 0);
  });

  it("reports body_too_large when an oversized JSON body carries no recoverable usage block", async () => {
    const body = `{"data":"${"x".repeat(700 * 1024)}"}`;
    const gaps: UsageGap[] = [];
    const deltas: ProxyUsageDelta[] = [];
    const tapped = tapLlmUsageStream(streamFromChunks([body]), "application/json", (d) => void deltas.push(d), {
      onGap: (g) => void gaps.push(g),
    });
    await readStreamText(tapped!);
    await settle();
    assert.equal(deltas.length, 0);
    assert.deepEqual(
      gaps.map((g) => g.reason),
      ["body_too_large"],
    );
  });
});

describe("withStreamUsageRequested", () => {
  it("adds stream_options.include_usage to streamed requests without re-serializing the body", () => {
    const original = '{ "model": "gpt-x", "seed": 12345678901234567890, "stream": true, "messages": [] }';
    const rewritten = withStreamUsageRequested(original);
    assert.ok(rewritten);
    assert.deepEqual(JSON.parse(rewritten).stream_options, { include_usage: true });
    assert.ok(rewritten.includes('"seed": 12345678901234567890'), "large integers are preserved verbatim");
    assert.ok(rewritten.endsWith('"stream": true, "messages": [] }'));
  });

  it("leaves non-streamed, already-configured, and non-object bodies untouched", () => {
    assert.equal(withStreamUsageRequested('{"model":"m","messages":[]}'), null);
    assert.equal(withStreamUsageRequested('{"stream":false}'), null);
    assert.equal(withStreamUsageRequested('{"stream":true,"stream_options":{"include_usage":false}}'), null);
    assert.equal(withStreamUsageRequested('{"stream":true,"stream_options":{"include_usage":true}}'), null);
    assert.equal(withStreamUsageRequested("[1,2,3]"), null);
    assert.equal(withStreamUsageRequested("not json"), null);
    assert.equal(withStreamUsageRequested(""), null);
  });
});

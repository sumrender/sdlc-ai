import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  classifyPricingTier,
  clearOpenCodeModelsCache,
  computeCostUsd,
  getCachedModelPricing,
  listAvailableOpenCodeModels,
} from "./opencode-models.js";

const DEFAULTS = {
  developer: "opencode/deepseek-v4.1-flash-free",
  fast: "opencode/deepseek-v4.1-flash-free",
};

describe("opencode-models integration", () => {
  beforeEach(() => {
    clearOpenCodeModelsCache();
  });

  it("returns deterministic fake models including Go, Free, and Zen paid without calling fetch", async () => {
    let fetchCalls = 0;
    const result = await listAvailableOpenCodeModels({
      fakes: true,
      defaultModels: DEFAULTS,
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("should not call fetch");
      },
    });

    assert.equal(fetchCalls, 0);
    assert.equal(result.source, "fakes");
    assert.equal(result.warning, null);
    assert.deepEqual(result.defaultModels, DEFAULTS);
    assert.deepEqual(
      result.models.map((m) => ({ id: m.id, provider: m.provider, free: m.free, tier: m.tier })),
      [
        { id: "opencode-go/claude-haiku-5-5", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/gpt-5.6-luna", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/gemini-4-argon", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode/deepseek-v4.1-flash-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/beam-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/claude-sonnet-5-5", provider: "opencode", free: false, tier: "paid" },
      ],
    );
  });

  it("returns fallback models and warning when API key is missing", async () => {
    const result = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "",
      defaultModels: DEFAULTS,
    });

    assert.equal(result.source, "fallback");
    assert.match(result.warning ?? "", /API key is not configured/i);
    assert.deepEqual(
      result.models.map((m) => ({ id: m.id, free: m.free, tier: m.tier })),
      [
        { id: "opencode/deepseek-v4.1-flash-free", free: true, tier: "free" },
        { id: "opencode/beam-free", free: true, tier: "free" },
        { id: "opencode/big-pickle", free: true, tier: "free" },
      ],
    );
  });

  it("fetches Go and Zen in parallel, filters embedding models, deduplicates, and applies priority sorting", async () => {
    const seenUrls: string[] = [];
    const seenAuths: string[] = [];

    const result = await listAvailableOpenCodeModels({
      fakes: false,
      goBaseUrl: "https://opencode.ai/zen/go/v1/",
      zenBaseUrl: "https://opencode.ai/zen/v1/",
      apiKey: "oc_sk_test_123",
      defaultModels: DEFAULTS,
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        seenUrls.push(url);
        seenAuths.push(headers.get("authorization") ?? "");

        if (url === "https://opencode.ai/zen/go/v1/models") {
          return new Response(
            JSON.stringify({
              data: [
                { id: "z-go-custom" },
                { id: "deepseek-v4-pro" },
                { id: "text-embedding-3" },
                { id: "grok-4.7" },
                { id: "gemini-4-argon" },
                { id: "gpt-6-luna" },
                { id: "gpt-5.6-luna" },
                { id: "claude-haiku-5-5" },
                { id: "deepseek-v4.1-flash" },
                { id: "a-go-custom" },
                { id: "claude-haiku-5-5" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (url === "https://opencode.ai/zen/v1/models") {
          return new Response(
            JSON.stringify({
              data: [
                { id: "gpt-5.3-codex" },
                { id: "zeta-free" },
                { id: "big-pickle" },
                { id: "alpha-free" },
                { id: "claude-sonnet-5-5" },
                { id: "vec-model", type: "embedding" },
                { id: "beam-free" },
                { id: "deepseek-v4.1-flash-free" },
                { id: "beam-free" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    assert.deepEqual(seenUrls.sort(), [
      "https://opencode.ai/zen/go/v1/models",
      "https://opencode.ai/zen/v1/models",
    ]);
    assert.deepEqual(seenAuths, ["Bearer oc_sk_test_123", "Bearer oc_sk_test_123"]);
    assert.equal(result.source, "opencode");
    assert.equal(result.warning, null);
    assert.deepEqual(
      result.models.map((m) => ({ id: m.id, provider: m.provider, free: m.free, tier: m.tier })),
      [
        { id: "opencode-go/claude-haiku-5-5", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/gpt-5.6-luna", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/gpt-6-luna", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/gemini-4-argon", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/grok-4.7", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/deepseek-v4-pro", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/a-go-custom", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode-go/z-go-custom", provider: "opencode-go", free: false, tier: "go" },
        { id: "opencode/deepseek-v4.1-flash-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/beam-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/big-pickle", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/alpha-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/zeta-free", provider: "opencode", free: true, tier: "free" },
        { id: "opencode/claude-sonnet-5-5", provider: "opencode", free: false, tier: "paid" },
        { id: "opencode/gpt-5.3-codex", provider: "opencode", free: false, tier: "paid" },
      ],
    );
  });

  it("returns successful models plus concise warning when one endpoint fails (Promise.allSettled)", async () => {
    const goOkZenFail = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_partial",
      defaultModels: DEFAULTS,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/zen/go/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "claude-haiku-5-5" }] }), { status: 200 });
        }
        return new Response("Server Error", { status: 503 });
      },
    });

    assert.equal(goOkZenFail.source, "opencode");
    assert.deepEqual(
      goOkZenFail.models.map((m) => m.id),
      ["opencode-go/claude-haiku-5-5"],
    );
    assert.match(goOkZenFail.warning ?? "", /OpenCode Zen returned HTTP 503/i);

    const goFailZenOk = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_partial_2",
      defaultModels: DEFAULTS,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/zen/go/v1/models")) {
          throw new Error("network down with oc_sk_partial_2");
        }
        return new Response(JSON.stringify({ data: [{ id: "beam-free" }] }), { status: 200 });
      },
    });

    assert.equal(goFailZenOk.source, "opencode");
    assert.deepEqual(
      goFailZenOk.models.map((m) => m.id),
      ["opencode/beam-free"],
    );
    assert.ok(!(goFailZenOk.warning ?? "").includes("oc_sk_partial_2"));
    assert.match(goFailZenOk.warning ?? "", /OpenCode Go fetch failed.*<REDACTED>/i);
  });

  it("caches results for 5 minutes, honors refresh=true, and bounds cache to 200 entries", async () => {
    let nowMs = 1_000_000;
    let goFetchCount = 0;
    let zenFetchCount = 0;

    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/zen/go/")) {
        goFetchCount += 1;
        return new Response(JSON.stringify({ data: [{ id: "claude-haiku-5-5" }] }), { status: 200 });
      }
      zenFetchCount += 1;
      return new Response(
        JSON.stringify({
          data: [{ id: zenFetchCount === 1 ? "beam-free" : "deepseek-v4.1-flash-free" }],
        }),
        { status: 200 },
      );
    };

    const r1 = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "key-a",
      defaultModels: DEFAULTS,
      fetch: fakeFetch,
      now: () => nowMs,
    });
    assert.equal(goFetchCount, 1);
    assert.equal(zenFetchCount, 1);
    assert.equal(r1.models[1]?.rawId, "beam-free");

    // Within 5m TTL -> cached
    nowMs += 4 * 60 * 1000;
    const r2 = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "key-a",
      defaultModels: DEFAULTS,
      fetch: fakeFetch,
      now: () => nowMs,
    });
    assert.equal(goFetchCount, 1);
    assert.equal(zenFetchCount, 1);
    assert.equal(r2.models[1]?.rawId, "beam-free");

    // refresh: true -> bypasses cache for key-a
    const r3 = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "key-a",
      refresh: true,
      defaultModels: DEFAULTS,
      fetch: fakeFetch,
      now: () => nowMs,
    });
    assert.equal(goFetchCount, 2);
    assert.equal(zenFetchCount, 2);
    assert.equal(r3.models[1]?.rawId, "deepseek-v4.1-flash-free");

    // Insert 200 distinct keys -> evicts key-a (oldest) when bounded to 200
    for (let i = 0; i < 200; i += 1) {
      await listAvailableOpenCodeModels({
        fakes: false,
        apiKey: `key-evict-${i}`,
        defaultModels: DEFAULTS,
        fetch: fakeFetch,
        now: () => nowMs,
      });
    }
    const callsBeforeKeyARecheck = zenFetchCount;
    await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "key-a",
      defaultModels: DEFAULTS,
      fetch: fakeFetch,
      now: () => nowMs,
    });
    assert.equal(zenFetchCount, callsBeforeKeyARecheck + 1);
  });

  it("returns fallback models and redacts apiKey when both upstreams fail or return invalid schemas", async () => {
    const httpError = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_secret_value",
      defaultModels: DEFAULTS,
      fetch: async () => new Response("Unauthorized", { status: 401 }),
    });
    assert.equal(httpError.source, "fallback");
    assert.match(httpError.warning ?? "", /401/);

    const badSchema = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_secret_value",
      defaultModels: DEFAULTS,
      fetch: async () => new Response(JSON.stringify({ nope: [] }), { status: 200 }),
    });
    assert.equal(badSchema.source, "fallback");
    assert.match(badSchema.warning ?? "", /unexpected payload/i);

    const networkErr = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_secret_value",
      defaultModels: DEFAULTS,
      fetch: async () => {
        throw new Error("connect failed with token oc_sk_secret_value");
      },
    });
    assert.equal(networkErr.source, "fallback");
    assert.ok(!(networkErr.warning ?? "").includes("oc_sk_secret_value"));
    assert.match(networkErr.warning ?? "", /<REDACTED>/);
  });

  it("parses cost tables, classifies pricing tiers, and computes costUsd", async () => {
    const result = await listAvailableOpenCodeModels({
      fakes: false,
      apiKey: "oc_sk_cost",
      defaultModels: DEFAULTS,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/zen/go/")) {
          return new Response(JSON.stringify({ data: [{ id: "claude-haiku-5-5" }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: "deepseek-v4.1-flash-free", cost: { input: 0, output: 0 } },
              {
                id: "claude-sonnet-5-5",
                cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const paid = result.models.find((m) => m.id === "opencode/claude-sonnet-5-5");
    assert.deepEqual(paid?.cost, { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } });
    assert.equal(classifyPricingTier("opencode-go/claude-haiku-5-5"), "go");
    assert.equal(classifyPricingTier("opencode/deepseek-v4.1-flash-free"), "free");
    assert.equal(classifyPricingTier("opencode/claude-sonnet-5-5"), "paid");

    const pricing = getCachedModelPricing("opencode/claude-sonnet-5-5");
    assert.ok(pricing);
    const usd = computeCostUsd(
      { inputTokens: 1_000_000, outputTokens: 500_000, reasoningTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 },
      pricing,
      "paid",
    );
    assert.ok(usd !== null && Math.abs(usd - 10.8) < 1e-9);
    assert.equal(computeCostUsd({ inputTokens: 1000, outputTokens: 500 }, pricing, "free"), 0);
    assert.equal(computeCostUsd({ inputTokens: 1000, outputTokens: 500 }, pricing, "go"), null);
  });

  it("blocks SSRF custom goBaseUrl/zenBaseUrl cleanly with a warning without calling fetch", async () => {
    let fetchCalls = 0;
    const result = await listAvailableOpenCodeModels({
      fakes: false,
      goBaseUrl: "http://169.254.169.254/latest/meta-data",
      zenBaseUrl: "https://internal.example.com/v1",
      apiKey: "oc_sk_secret",
      defaultModels: DEFAULTS,
      lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch unsafe baseUrl");
      },
    });

    assert.equal(fetchCalls, 0);
    assert.equal(result.source, "fallback");
    assert.match(result.warning ?? "", /forbidden/i);
  });

  it("H2: passes redirect: 'error' to fetch and rejects simulated 302 redirects cleanly without leaking API key", async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const result = await listAvailableOpenCodeModels({
      fakes: false,
      goBaseUrl: "https://models.example.com/go/v1",
      zenBaseUrl: "https://models.example.com/zen/v1",
      apiKey: "oc_sk_redirect_secret",
      defaultModels: DEFAULTS,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (_input, init) => {
        seenRedirects.push(init?.redirect);
        if (init?.redirect === "error") {
          throw new TypeError("redirect mode is set to error (302 to http://169.254.169.254/)");
        }
        return new Response(null, {
          status: 302,
          headers: { Location: "http://169.254.169.254/latest/meta-data" },
        });
      },
    });

    assert.deepEqual(seenRedirects, ["error", "error"]);
    assert.equal(result.source, "fallback");
    assert.match(result.warning ?? "", /redirect/i);
    assert.equal((result.warning ?? "").includes("oc_sk_redirect_secret"), false);
  });
});

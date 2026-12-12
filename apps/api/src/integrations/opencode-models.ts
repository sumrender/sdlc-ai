import { createHash } from "node:crypto";
import {
  ModelCostSchema,
  redactSecrets,
  type AvailableModel,
  type AvailableModelsResponse,
  type ModelCost,
  type ModelCostRates,
  type ModelTier,
  type PricingTier,
} from "@sdlc-ai/shared";
import { z } from "zod";
import type { OutboundDnsLookupFn } from "../security/outbound-url.js";
import { safeFetch } from "../security/safe-fetch.js";

export const DEFAULT_OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";
export const DEFAULT_OPENCODE_BASE_URL = "https://opencode.ai/zen/v1";
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const REQUEST_TIMEOUT_MS = 8_000;

const PRIORITY_GO_RAW_IDS = [
  "claude-haiku-5-5",
  "gpt-5.6-luna",
  "gpt-6-luna",
  "gemini-4-argon",
  "grok-4.7",
  "deepseek-v4.1-flash",
  "deepseek-v4-pro",
] as const;

const PRIORITY_FREE_RAW_IDS = [
  "deepseek-v4.1-flash-free",
  "beam-free",
  "big-pickle",
] as const;

const FAKE_GO_RAW_IDS = [
  "claude-haiku-5-5",
  "gpt-5.6-luna",
  "gemini-4-argon",
] as const;

const FAKE_ZEN_RAW_IDS = [
  "deepseek-v4.1-flash-free",
  "beam-free",
  "claude-sonnet-5-5",
] as const;

const FALLBACK_RAW_IDS = [
  "deepseek-v4.1-flash-free",
  "beam-free",
  "big-pickle",
] as const;

const OpenCodeModelsUpstreamSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().trim().min(1),
      type: z.string().nullish(),
      cost: ModelCostSchema.optional(),
    }),
  ),
});

interface CacheEntry {
  models: AvailableModel[];
  expiresAt: number;
}

const modelsCache = new Map<string, CacheEntry>();
const modelPricingIndex = new Map<string, AvailableModel>();
const MAX_PRICING_INDEX_ENTRIES = 500;

export function clearOpenCodeModelsCache(): void {
  modelsCache.clear();
  modelPricingIndex.clear();
}

function indexModelPricing(models: readonly AvailableModel[]): void {
  for (const model of models) {
    if (modelPricingIndex.has(model.id)) {
      modelPricingIndex.delete(model.id);
    }
    modelPricingIndex.set(model.id, model);
    while (modelPricingIndex.size > MAX_PRICING_INDEX_ENTRIES) {
      const oldest = modelPricingIndex.keys().next().value;
      if (oldest === undefined) break;
      modelPricingIndex.delete(oldest);
    }
  }
}

export function getCachedModelEntry(modelId: string): AvailableModel | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const exact = modelPricingIndex.get(trimmed);
  if (exact) return exact;
  const bare = trimmed.split("#")[0]?.trim() ?? trimmed;
  const byBare = modelPricingIndex.get(bare);
  if (byBare) return byBare;
  if (!bare.includes("/")) {
    return modelPricingIndex.get(`opencode/${bare}`) ?? modelPricingIndex.get(`opencode-go/${bare}`);
  }
  return undefined;
}

export function getCachedModelPricing(modelId: string): ModelCost | null {
  return getCachedModelEntry(modelId)?.cost ?? null;
}

export function classifyPricingTier(modelId: string, cachedModel?: AvailableModel): PricingTier {
  const resolved = cachedModel ?? getCachedModelEntry(modelId);
  if (resolved?.tier) return resolved.tier;
  const clean = modelId.trim().split("#")[0]?.trim() ?? modelId.trim();
  if (clean.startsWith("opencode-go/")) return "go";
  const slashIdx = clean.indexOf("/");
  const raw = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  if (raw.endsWith("-free") || raw === "big-pickle") return "free";
  if (resolved?.free) return "free";
  if (resolved?.cost) {
    const inp = resolved.cost.input ?? 0;
    const out = resolved.cost.output ?? 0;
    if (inp === 0 && out === 0 && !resolved.cost.overrides) return "free";
  }
  return "paid";
}

function selectPricingRates(pricing: ModelCost | ModelCostRates, inputTokens: number): ModelCostRates {
  if ("overrides" in pricing && pricing.overrides) {
    // OpenCode Zen models may supply threshold overrides (e.g. ">200000" or "high_context");
    // check numeric threshold keys if present, otherwise use base rates.
    for (const [key, override] of Object.entries(pricing.overrides)) {
      const m = key.match(/^>?\s*(\d+)$/);
      if (m?.[1] && inputTokens > Number(m[1])) {
        return {
          input: override.input ?? pricing.input,
          output: override.output ?? pricing.output,
          cache: override.cache ?? pricing.cache,
        };
      }
    }
  }
  return pricing;
}

/**
 * Computes USD cost from token counts and OpenCode per-1M-token pricing tables.
 * Returns `0` for `free` tier and `null` for `go` (subscription-included) or unknown pricing.
 */
export function computeCostUsd(
  tokens: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
  pricing: ModelCost | ModelCostRates | null | undefined,
  tier?: PricingTier | null,
): number | null {
  if (tier === "free") return 0;
  if (tier === "go") return null;
  if (!pricing) return null;

  const rates = selectPricingRates(pricing, tokens.inputTokens);
  if (
    rates.input === undefined &&
    rates.output === undefined &&
    rates.cache?.read === undefined &&
    rates.cache?.write === undefined
  ) {
    return null;
  }

  const inputCost = (tokens.inputTokens / 1_000_000) * (rates.input ?? 0);
  const outputCost = ((tokens.outputTokens + (tokens.reasoningTokens ?? 0)) / 1_000_000) * (rates.output ?? 0);
  const cacheReadCost = ((tokens.cacheReadTokens ?? 0) / 1_000_000) * (rates.cache?.read ?? 0);
  const cacheWriteCost = ((tokens.cacheWriteTokens ?? 0) / 1_000_000) * (rates.cache?.write ?? 0);
  return inputCost + outputCost + cacheReadCost + cacheWriteCost;
}

function setBoundedCacheEntry(key: string, entry: CacheEntry): void {
  if (modelsCache.has(key)) {
    modelsCache.delete(key);
  }
  modelsCache.set(key, entry);
  while (modelsCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = modelsCache.keys().next().value;
    if (oldestKey === undefined) break;
    modelsCache.delete(oldestKey);
  }
}

export type OpenCodeCatalogProvider = "opencode-go" | "opencode";

export function normalizeOpenCodeModel(
  rawId: string,
  provider: OpenCodeCatalogProvider = "opencode",
  cost?: ModelCost,
): AvailableModel {
  const cleanedRawId = rawId.trim();
  if (provider === "opencode-go") {
    return {
      id: `opencode-go/${cleanedRawId}`,
      rawId: cleanedRawId,
      provider: "opencode-go",
      label: cleanedRawId,
      free: false,
      tier: "go",
      ...(cost ? { cost } : {}),
    };
  }

  const free =
    cleanedRawId.endsWith("-free") ||
    cleanedRawId === "big-pickle" ||
    Boolean(cost && (cost.input ?? 0) === 0 && (cost.output ?? 0) === 0 && !cost.overrides);
  return {
    id: `opencode/${cleanedRawId}`,
    rawId: cleanedRawId,
    provider: "opencode",
    label: cleanedRawId,
    free,
    tier: free ? "free" : "paid",
    ...(cost ? { cost } : {}),
  };
}

function modelTierRank(model: AvailableModel): 0 | 1 | 2 {
  const tier: ModelTier =
    model.tier ?? (model.provider === "opencode-go" ? "go" : model.free ? "free" : "paid");
  if (tier === "go") return 0;
  if (tier === "free") return 1;
  return 2;
}

function priorityCompare(a: AvailableModel, b: AvailableModel, priorityList: readonly string[]): number {
  const pa = priorityList.indexOf(a.rawId);
  const pb = priorityList.indexOf(b.rawId);
  if (pa !== -1 && pb !== -1) return pa - pb;
  if (pa !== -1) return -1;
  if (pb !== -1) return 1;
  return a.rawId.localeCompare(b.rawId) || a.id.localeCompare(b.id);
}

export function sortOpenCodeModels(models: readonly AvailableModel[]): AvailableModel[] {
  return [...models].sort((a, b) => {
    const rankA = modelTierRank(a);
    const rankB = modelTierRank(b);
    if (rankA !== rankB) return rankA - rankB;
    if (rankA === 0) return priorityCompare(a, b, PRIORITY_GO_RAW_IDS);
    if (rankA === 1) return priorityCompare(a, b, PRIORITY_FREE_RAW_IDS);
    return a.rawId.localeCompare(b.rawId) || a.id.localeCompare(b.id);
  });
}

function isEmbeddingOnlyModel(item: { id: string; type?: string | null }): boolean {
  return item.type?.trim().toLowerCase() === "embedding" || /embedding/i.test(item.id);
}

function normalizeProviderCatalog(
  items: ReadonlyArray<{ id: string; type?: string | null; cost?: ModelCost }>,
  provider: OpenCodeCatalogProvider,
): AvailableModel[] {
  const seen = new Set<string>();
  const normalized: AvailableModel[] = [];
  for (const item of items) {
    const cleaned = item.id.trim();
    if (!cleaned || isEmbeddingOnlyModel({ id: cleaned, type: item.type }) || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    normalized.push(normalizeOpenCodeModel(cleaned, provider, item.cost));
  }
  return normalized;
}

function buildCacheKey(
  goBaseUrl: string,
  goApiKey: string,
  zenBaseUrl: string,
  zenApiKey: string,
): string {
  const goHash = createHash("sha256").update(goApiKey).digest("hex");
  const zenHash = createHash("sha256").update(zenApiKey).digest("hex");
  return `${goBaseUrl}:${goHash}|${zenBaseUrl}:${zenHash}`;
}

type CatalogFetchOutcome =
  | { ok: true; models: AvailableModel[] }
  | { ok: false; warning: string };

async function fetchProviderCatalog(
  label: string,
  provider: OpenCodeCatalogProvider,
  baseUrl: string,
  apiKey: string,
  injectedFetch: typeof globalThis.fetch | undefined,
  lookupFn?: OutboundDnsLookupFn,
): Promise<CatalogFetchOutcome> {
  if (!apiKey) {
    return { ok: false, warning: `${label} API key is not configured.` };
  }

  const endpoint = `${baseUrl}/models`;
  try {
    const isCustomBaseUrl =
      baseUrl !== DEFAULT_OPENCODE_GO_BASE_URL && baseUrl !== DEFAULT_OPENCODE_BASE_URL;
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    };
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    // Tenant-supplied base URLs go through safeFetch, which validates the target
    // and pins the connection to the validated address (no DNS rebinding window).
    const res = isCustomBaseUrl
      ? await safeFetch(
          endpoint,
          { method: "GET", headers, signal },
          { ...(lookupFn ? { lookupFn } : {}), ...(injectedFetch ? { fetchImpl: injectedFetch } : {}) },
        )
      : await (injectedFetch ?? globalThis.fetch)(endpoint, {
          method: "GET",
          headers,
          redirect: "error",
          signal,
        });

    if (!res.ok) {
      return { ok: false, warning: `${label} returned HTTP ${res.status}.` };
    }

    const rawBody: unknown = await res.json();
    const parsed = OpenCodeModelsUpstreamSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        warning: `${label} returned an unexpected payload (${parsed.error.issues[0]?.message ?? "invalid schema"}).`,
      };
    }

    const models = normalizeProviderCatalog(parsed.data.data, provider);
    if (models.length === 0) {
      return { ok: false, warning: `${label} returned no usable models.` };
    }

    return { ok: true, models };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(rawMsg, [apiKey]);
    return { ok: false, warning: `${label} fetch failed (${safeMsg}).` };
  }
}

export interface ListAvailableModelsOptions {
  fakes: boolean;
  baseUrl?: string;
  goBaseUrl?: string;
  zenBaseUrl?: string;
  apiKey?: string;
  goApiKey?: string;
  zenApiKey?: string;
  defaultModels: {
    developer: string;
    fast: string;
  };
  refresh?: boolean;
  fetch?: typeof globalThis.fetch;
  lookupFn?: OutboundDnsLookupFn;
  now?: () => number;
}

/**
 * Fetches and normalizes available OpenCode Go and OpenCode Zen models in parallel
 * with a bounded 5-minute TTL cache, deterministic fakes support, and graceful
 * partial-success or fallback handling.
 */
export async function listAvailableOpenCodeModels(
  options: ListAvailableModelsOptions,
): Promise<AvailableModelsResponse> {
  const fallbackModels = sortOpenCodeModels(
    normalizeProviderCatalog(
      FALLBACK_RAW_IDS.map((id) => ({ id })),
      "opencode",
    ),
  );

  if (options.fakes) {
    const fakeModels = sortOpenCodeModels([
      ...normalizeProviderCatalog(
        FAKE_GO_RAW_IDS.map((id) => ({ id })),
        "opencode-go",
      ),
      ...normalizeProviderCatalog(
        FAKE_ZEN_RAW_IDS.map((id) => ({ id })),
        "opencode",
      ),
    ]);
    return {
      models: fakeModels,
      defaultModels: options.defaultModels,
      source: "fakes",
      warning: null,
    };
  }

  const goKey = (options.goApiKey ?? options.apiKey)?.trim() ?? "";
  const zenKey = (options.zenApiKey ?? options.apiKey)?.trim() ?? "";
  if (!goKey && !zenKey) {
    return {
      models: fallbackModels,
      defaultModels: options.defaultModels,
      source: "fallback",
      warning: "OpenCode API key is not configured; showing fallback models.",
    };
  }

  const cleanGoBaseUrl = (options.goBaseUrl?.trim() || DEFAULT_OPENCODE_GO_BASE_URL).replace(/\/+$/, "");
  const cleanZenBaseUrl = (
    options.zenBaseUrl?.trim() ||
    options.baseUrl?.trim() ||
    DEFAULT_OPENCODE_BASE_URL
  ).replace(/\/+$/, "");
  const cacheKey = buildCacheKey(cleanGoBaseUrl, goKey, cleanZenBaseUrl, zenKey);
  const now = options.now ?? Date.now;
  const currentTime = now();

  if (!options.refresh) {
    const cached = modelsCache.get(cacheKey);
    if (cached && cached.expiresAt > currentTime) {
      return {
        models: cached.models,
        defaultModels: options.defaultModels,
        source: "opencode",
        warning: null,
      };
    }
  }

  const fetchImpl = options.fetch;
  const [goSettled, zenSettled] = await Promise.allSettled([
    fetchProviderCatalog("OpenCode Go", "opencode-go", cleanGoBaseUrl, goKey, fetchImpl, options.lookupFn),
    fetchProviderCatalog("OpenCode Zen", "opencode", cleanZenBaseUrl, zenKey, fetchImpl, options.lookupFn),
  ]);

  const allModels: AvailableModel[] = [];
  const warnings: string[] = [];
  const secretsToRedact = [goKey, zenKey].filter((k) => k.length > 0);

  for (const [label, settled] of [
    ["OpenCode Go", goSettled],
    ["OpenCode Zen", zenSettled],
  ] as const) {
    if (settled.status === "fulfilled") {
      if (settled.value.ok) {
        allModels.push(...settled.value.models);
      } else {
        warnings.push(settled.value.warning);
      }
    } else {
      const rawMsg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
      warnings.push(`${label} fetch failed (${redactSecrets(rawMsg, secretsToRedact)}).`);
    }
  }

  if (allModels.length === 0) {
    return {
      models: fallbackModels,
      defaultModels: options.defaultModels,
      source: "fallback",
      warning: `${warnings.join(" ")} Showing fallback models.`.trim(),
    };
  }

  const sorted = sortOpenCodeModels(allModels);
  indexModelPricing(sorted);
  const combinedWarning = warnings.length > 0 ? warnings.join(" ") : null;

  if (!combinedWarning) {
    setBoundedCacheEntry(cacheKey, {
      models: sorted,
      expiresAt: now() + CACHE_TTL_MS,
    });
  }

  return {
    models: sorted,
    defaultModels: options.defaultModels,
    source: "opencode",
    warning: combinedWarning,
  };
}

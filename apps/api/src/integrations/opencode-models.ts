import { createHash } from "node:crypto";
import {
  redactSecrets,
  type AvailableModel,
  type AvailableModelsResponse,
  type ModelTier,
} from "@sdlc-ai/shared";
import { z } from "zod";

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
    }),
  ),
});

interface CacheEntry {
  models: AvailableModel[];
  expiresAt: number;
}

const modelsCache = new Map<string, CacheEntry>();

export function clearOpenCodeModelsCache(): void {
  modelsCache.clear();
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
    };
  }

  const free = cleanedRawId.endsWith("-free") || cleanedRawId === "big-pickle";
  return {
    id: `opencode/${cleanedRawId}`,
    rawId: cleanedRawId,
    provider: "opencode",
    label: cleanedRawId,
    free,
    tier: free ? "free" : "paid",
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
  items: ReadonlyArray<{ id: string; type?: string | null }>,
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
    normalized.push(normalizeOpenCodeModel(cleaned, provider));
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
  fetchImpl: typeof globalThis.fetch,
): Promise<CatalogFetchOutcome> {
  if (!apiKey) {
    return { ok: false, warning: `${label} API key is not configured.` };
  }

  const endpoint = `${baseUrl}/models`;
  try {
    const res = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const [goSettled, zenSettled] = await Promise.allSettled([
    fetchProviderCatalog("OpenCode Go", "opencode-go", cleanGoBaseUrl, goKey, fetchImpl),
    fetchProviderCatalog("OpenCode Zen", "opencode", cleanZenBaseUrl, zenKey, fetchImpl),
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

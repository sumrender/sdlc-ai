import type { AvailableModel, ModelTier } from "@sdlc-ai/shared";

/** Strips known OpenCode provider prefixes for concise display labels. */
export function stripProviderPrefix(modelId: string): string {
  if (modelId.startsWith("opencode-go/")) return modelId.slice("opencode-go/".length);
  if (modelId.startsWith("opencode/")) return modelId.slice("opencode/".length);
  return modelId;
}

/** Resolves the display tier for a catalog model entry. */
export function getModelTier(model: AvailableModel): ModelTier {
  if (model.tier) return model.tier;
  if (model.provider === "opencode-go" || model.id.startsWith("opencode-go/")) return "go";
  if (model.free) return "free";
  return "paid";
}

/**
 * Matches a stored model ID (which may be prefixed like `opencode-go/claude-haiku-5-5`
 * or bare like `claude-haiku-5-5`) against the live catalog.
 */
export function resolveConfiguredModel(
  configuredId: string,
  models: readonly AvailableModel[],
): AvailableModel | undefined {
  const trimmed = configuredId.trim();
  if (!trimmed) return undefined;
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact;
  if (!trimmed.includes("/")) {
    return (
      models.find((m) => m.id === `opencode/${trimmed}`) ??
      models.find((m) => m.rawId === trimmed)
    );
  }
  return undefined;
}

/** Determines the tier badge for a configured model string, falling back when uncataloged. */
export function getConfiguredModelTier(
  modelId: string,
  models: readonly AvailableModel[],
): ModelTier {
  const resolved = resolveConfiguredModel(modelId, models);
  if (resolved) return getModelTier(resolved);
  if (modelId.startsWith("opencode-go/")) return "go";
  const raw = stripProviderPrefix(modelId);
  if (raw.endsWith("-free") || raw === "big-pickle") return "free";
  return "paid";
}

export interface PartitionedModels {
  go: AvailableModel[];
  free: AvailableModel[];
  paid: AvailableModel[];
}

/** Splits models into Go, Free, and Paid Zen groups while preserving catalog sort order. */
export function partitionModelsByTier(models: readonly AvailableModel[]): PartitionedModels {
  const go: AvailableModel[] = [];
  const free: AvailableModel[] = [];
  const paid: AvailableModel[] = [];
  for (const model of models) {
    const tier = getModelTier(model);
    if (tier === "go") go.push(model);
    else if (tier === "free") free.push(model);
    else paid.push(model);
  }
  return { go, free, paid };
}

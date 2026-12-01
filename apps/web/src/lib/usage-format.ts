import type { AgentRunDto, PricingTier, TokenUsage } from "@sdlc-ai/shared";

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  tiers: PricingTier[];
}

export function formatTokenCount(count: number | null | undefined): string {
  const n = count ?? 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function formatCostUsd(costUsd: number | null | undefined, tier?: PricingTier | null): string {
  if (tier === "free") return "Free";
  if (tier === "go") return "Go (included)";
  if (costUsd === null || costUsd === undefined) return "—";
  if (costUsd === 0) return "$0.0000";
  if (costUsd < 1) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function hasTokenUsage(
  u: Pick<TokenUsage, "inputTokens" | "outputTokens" | "reasoningTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd">,
): boolean {
  return (
    u.inputTokens > 0 ||
    u.outputTokens > 0 ||
    u.reasoningTokens > 0 ||
    u.cacheReadTokens > 0 ||
    u.cacheWriteTokens > 0 ||
    u.costUsd !== null
  );
}

export function formatRunUsageSummary(run: AgentRunDto): string {
  const tokens = `${formatTokenCount(run.inputTokens)} in · ${formatTokenCount(run.outputTokens)} out`;
  const cost = formatCostUsd(run.costUsd, run.pricingTier);
  return cost === "—" ? tokens : `${tokens} · ${cost}`;
}

export function sumTaskUsage(agentRuns: readonly AgentRunDto[]): UsageTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let paidCostSum = 0;
  let hasPaidCost = false;
  const tierSet = new Set<PricingTier>();

  for (const run of agentRuns) {
    inputTokens += run.inputTokens;
    outputTokens += run.outputTokens;
    reasoningTokens += run.reasoningTokens;
    cacheReadTokens += run.cacheReadTokens;
    cacheWriteTokens += run.cacheWriteTokens;
    if (run.pricingTier) tierSet.add(run.pricingTier);
    if (run.costUsd !== null && run.costUsd !== undefined && run.pricingTier !== "go") {
      paidCostSum += run.costUsd;
      hasPaidCost = true;
    }
  }

  const tiers = [...tierSet];
  const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
  let costUsd: number | null = hasPaidCost ? paidCostSum : null;
  if (!hasPaidCost && tiers.length === 1 && tiers[0] === "free") {
    costUsd = 0;
  }

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
    tiers,
  };
}

export function formatTaskCostLabel(totals: UsageTotals): string {
  if (totals.tiers.length === 1) {
    return formatCostUsd(totals.costUsd, totals.tiers[0]);
  }
  if (totals.costUsd !== null) {
    const base = formatCostUsd(totals.costUsd, "paid");
    return totals.tiers.includes("go") ? `${base} + Go` : base;
  }
  if (totals.tiers.includes("go")) return "Go (included)";
  if (totals.tiers.includes("free")) return "Free";
  return "—";
}

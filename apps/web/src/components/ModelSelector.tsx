import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, ChevronDown, Cpu, RefreshCw, Search } from "lucide-react";
import type { AvailableModel, ModelTier, ProjectSummary } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { Input } from "~/components/ui/input";
import { useApi } from "~/lib/api-context";
import {
  getConfiguredModelTier,
  getModelTier,
  partitionModelsByTier,
  resolveConfiguredModel,
  stripProviderPrefix,
} from "~/lib/models";
import {
  modelsQueryKey,
  useAvailableModels,
  useProjectSettings,
  useUpdateProjectSettings,
} from "~/lib/settings-query";
import { cn } from "~/lib/utils";

type TargetMode = "both" | "developer" | "fast";

const TIER_BADGE_STYLES: Record<ModelTier, { label: string; className: string }> = {
  go: {
    label: "Go",
    className: "border-indigo-500/30 bg-indigo-500/15 px-1.5 py-0 text-[10px] font-semibold text-indigo-700",
  },
  free: {
    label: "Free",
    className: "border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0 text-[10px] font-semibold text-emerald-700",
  },
  paid: {
    label: "Zen",
    className: "border-slate-400/30 bg-slate-500/15 px-1.5 py-0 text-[10px] font-semibold text-slate-700",
  },
};

function TierBadge({ tier }: { tier: ModelTier }) {
  const spec = TIER_BADGE_STYLES[tier];
  return <Badge className={spec.className}>{spec.label}</Badge>;
}

export function ModelSelector({ activeProject }: { activeProject?: ProjectSummary | null }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [targetMode, setTargetMode] = useState<TargetMode>("both");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const { client } = useApi();
  const queryClient = useQueryClient();

  const projectId = activeProject?.id;
  const settingsQuery = useProjectSettings(projectId);
  const modelsQuery = useAvailableModels(projectId);
  const updateSettings = useUpdateProjectSettings(projectId ?? "", activeProject?.slug);
  const resetUpdateError = updateSettings.reset;

  useEffect(() => {
    setOpen(false);
    setRefreshError(null);
    resetUpdateError();
  }, [projectId, resetUpdateError]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      searchInputRef.current?.focus();
    } else {
      setSearch("");
    }
  }, [open]);

  const availableModels = modelsQuery.data?.models ?? [];
  const defaultModels = modelsQuery.data?.defaultModels ?? {
    developer: "opencode/deepseek-v4.1-flash-free",
    fast: "opencode/deepseek-v4.1-flash-free",
  };
  const currentModels = settingsQuery.data?.project.config.agent.models ?? defaultModels;
  // Until the project's settings have loaded, `currentModels` is only a
  // placeholder. Saving then would write that placeholder over the model the
  // user did not touch, so selection stays disabled until they are known.
  const settingsReady = settingsQuery.data !== undefined;

  const resolvedDev = useMemo(
    () => resolveConfiguredModel(currentModels.developer, availableModels),
    [currentModels.developer, availableModels],
  );
  const resolvedFast = useMemo(
    () => resolveConfiguredModel(currentModels.fast, availableModels),
    [currentModels.fast, availableModels],
  );

  const isSplit = resolvedDev && resolvedFast
    ? resolvedDev.id !== resolvedFast.id
    : currentModels.developer !== currentModels.fast;

  const devTier = getConfiguredModelTier(currentModels.developer, availableModels);
  const fastTier = getConfiguredModelTier(currentModels.fast, availableModels);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return availableModels;
    return availableModels.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.rawId.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q),
    );
  }, [availableModels, search]);

  const { go: goModels, free: freeModels, paid: paidModels } = useMemo(
    () => partitionModelsByTier(filteredModels),
    [filteredModels],
  );

  if (!activeProject) return null;

  const isArchived = activeProject.archivedAt !== null;

  const triggerDisplayLabel = isSplit
    ? `${stripProviderPrefix(currentModels.developer)} · ${stripProviderPrefix(currentModels.fast)}`
    : stripProviderPrefix(currentModels.developer);

  const triggerTooltip = isSplit
    ? `Developer: ${currentModels.developer}\nFast: ${currentModels.fast}`
    : currentModels.developer;

  const handleToggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        setRefreshError(null);
        resetUpdateError();
      }
      return next;
    });
  };

  const handleTargetModeChange = (mode: TargetMode) => {
    setTargetMode(mode);
    setRefreshError(null);
    resetUpdateError();
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh = await client.listModels(projectId, true);
      queryClient.setQueryData(modelsQueryKey(projectId), fresh);
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : "Failed to refresh models");
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectModel = async (model: AvailableModel) => {
    if (!settingsReady) return;
    setRefreshError(null);
    const nextModels =
      targetMode === "both"
        ? { developer: model.id, fast: model.id }
        : targetMode === "developer"
          ? { developer: model.id, fast: currentModels.fast }
          : { developer: currentModels.developer, fast: model.id };

    try {
      await updateSettings.mutateAsync({ models: nextModels });
      if (targetMode === "both") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    } catch {
      // Mutation error state is rendered via updateSettings.isError.
    }
  };

  const renderModelRow = (model: AvailableModel) => {
    const isDev = resolvedDev ? resolvedDev.id === model.id : currentModels.developer === model.id;
    const isFast = resolvedFast ? resolvedFast.id === model.id : currentModels.fast === model.id;
    const isActive = isDev || isFast;
    const tier = getModelTier(model);

    return (
      <button
        key={model.id}
        type="button"
        data-testid={`model-option-${model.id}`}
        disabled={updateSettings.isPending || isArchived || !settingsReady}
        onClick={() => {
          void handleSelectModel(model);
        }}
        title={model.id}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
          isActive
            ? "bg-secondary font-medium text-foreground"
            : "text-foreground/90 hover:bg-secondary/70",
          (updateSettings.isPending || isArchived || !settingsReady) && "cursor-not-allowed opacity-60",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex h-4 w-4 shrink-0 items-center justify-center">
            {isActive && <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />}
          </span>
          <span className="truncate font-mono text-[12px]">{model.label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          <TierBadge tier={tier} />
          {isDev && isFast ? (
            <Badge variant="info" className="px-1.5 py-0 text-[10px]">
              Active
            </Badge>
          ) : (
            <>
              {isDev && (
                <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                  Dev
                </Badge>
              )}
              {isFast && (
                <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                  Fast
                </Badge>
              )}
            </>
          )}
        </span>
      </button>
    );
  };

  return (
    <div ref={containerRef} className="relative">
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        data-testid="model-selector-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={triggerTooltip}
        onClick={handleToggleOpen}
        className={cn(
          "h-8 gap-1.5 border-border bg-background/90 px-2.5 text-xs font-medium shadow-xs hover:bg-secondary/70",
          open && "border-ring ring-1 ring-ring",
        )}
      >
        <Cpu className="h-3.5 w-3.5 shrink-0 text-[#f6821f]" aria-hidden />
        {!isSplit && (
          <span className="hidden sm:inline-flex">
            <TierBadge tier={devTier} />
          </span>
        )}
        <span className="max-w-[6.5rem] truncate font-mono text-[11px] sm:max-w-[11rem] lg:max-w-[15rem]">
          {triggerDisplayLabel}
        </span>
        {isSplit && (
          <Badge className="hidden border-amber-300 bg-amber-100 px-1.5 py-0 text-[10px] font-semibold text-amber-800 sm:inline-flex">
            Dev/Fast
          </Badge>
        )}
        <ChevronDown
          className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </Button>

      {open && (
        <div
          role="dialog"
          aria-label="Select AI Model"
          data-testid="model-selector-menu"
          className="fixed inset-x-3 top-14 z-50 mt-1.5 ml-auto max-w-[25rem] rounded-xl border border-border bg-card p-3 shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:ml-0 sm:w-[25rem]"
        >
          <div className="flex items-start justify-between gap-2 border-b border-border pb-2.5">
            <div className="min-w-0 flex-1 space-y-1 text-[11px]">
              <div className="flex items-center gap-1.5">
                <span className="w-16 shrink-0 font-medium text-muted-foreground">Developer:</span>
                <TierBadge tier={devTier} />
                <span className="truncate font-mono font-medium text-foreground" title={currentModels.developer}>
                  {stripProviderPrefix(currentModels.developer)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-16 shrink-0 font-medium text-muted-foreground">Fast:</span>
                <TierBadge tier={fastTier} />
                <span className="truncate font-mono font-medium text-foreground" title={currentModels.fast}>
                  {stripProviderPrefix(currentModels.fast)}
                </span>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Refresh models"
              title="Refresh models from OpenCode"
              disabled={refreshing || updateSettings.isPending}
              onClick={() => {
                void handleRefresh();
              }}
              className="h-7 w-7 shrink-0 p-0"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden />
            </Button>
          </div>

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">Apply to</span>
            <div
              role="group"
              aria-label="Target model role"
              className="inline-flex rounded-lg border border-border bg-secondary/50 p-0.5 text-[11px]"
            >
              {(
                [
                  { id: "both", label: "Both" },
                  { id: "developer", label: "Dev only" },
                  { id: "fast", label: "Fast only" },
                ] as const
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  aria-pressed={targetMode === mode.id}
                  disabled={updateSettings.isPending}
                  onClick={() => handleTargetModeChange(mode.id)}
                  className={cn(
                    "whitespace-nowrap rounded-md px-2 py-0.5 font-medium transition-colors",
                    targetMode === mode.id
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                    updateSettings.isPending && "cursor-not-allowed opacity-60",
                  )}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          </div>

          <div className="relative mt-2.5">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              ref={searchInputRef}
              type="search"
              data-testid="model-selector-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models…"
              className="h-8 pl-8 text-xs"
            />
          </div>

          {modelsQuery.data?.warning && (
            <div
              role="status"
              className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
              <span>{modelsQuery.data.warning}</span>
            </div>
          )}

          {!settingsReady && (
            <div
              role={settingsQuery.isError ? "alert" : "status"}
              data-testid="model-selector-settings-unavailable"
              className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
            >
              <span>
                {settingsQuery.isError
                  ? `Could not load this project's current models: ${settingsQuery.error.message}. Model selection is disabled.`
                  : "Loading this project's current models…"}
              </span>
              {settingsQuery.isError && (
                <button
                  type="button"
                  onClick={() => void settingsQuery.refetch()}
                  className="font-medium underline underline-offset-2"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {(updateSettings.isError || refreshError) && (
            <ErrorBanner className="mt-2 rounded-lg px-2.5 py-1.5 text-[11px]">
              {refreshError ?? updateSettings.error?.message}
            </ErrorBanner>
          )}

          <div className="mt-2.5 max-h-64 overflow-y-auto pr-0.5">
            {modelsQuery.isPending ? (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">Loading models…</p>
            ) : filteredModels.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">No matching models found.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {goModels.length > 0 && (
                  <div>
                    <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-indigo-700">
                      OpenCode Go
                    </p>
                    <div className="flex flex-col gap-0.5">{goModels.map(renderModelRow)}</div>
                  </div>
                )}
                {freeModels.length > 0 && (
                  <div>
                    <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                      Free Models
                    </p>
                    <div className="flex flex-col gap-0.5">{freeModels.map(renderModelRow)}</div>
                  </div>
                )}
                {paidModels.length > 0 && (
                  <div>
                    <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                      OpenCode Zen (Pay-as-you-go)
                    </p>
                    <div className="flex flex-col gap-0.5">{paidModels.map(renderModelRow)}</div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

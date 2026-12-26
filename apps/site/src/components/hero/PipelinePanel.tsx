import { HERO_PIPELINE_STAGES, type HeroStageEvidence } from "../../data/site-content";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/Badge";

export interface PipelinePanelProps {
  activeStage: HeroStageEvidence;
  onSelectStage: (stageId: string) => void;
}

export function PipelinePanel({ activeStage, onSelectStage }: PipelinePanelProps) {
  return (
    <div id="wb-panel-pipeline" role="tabpanel" aria-labelledby="wb-tab-pipeline" className="p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            Add Stripe webhook idempotency &amp; checkout retries
          </h2>
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">
            {activeStage.summaryTitle}
          </p>
        </div>
        <Badge
          variant={activeStage.stageKind === "HUMAN_REVIEW" ? "warning" : "success"}
          className="font-mono text-[11px]"
        >
          {activeStage.stageKind} &middot; {activeStage.badgeText}
        </Badge>
      </div>

      {/* Stepped Execution Trace */}
      <div className="mt-4 grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {HERO_PIPELINE_STAGES.map((stage) => {
          const isSelected = stage.id === activeStage.id;
          return (
            <button
              key={stage.id}
              type="button"
              onClick={() => onSelectStage(stage.id)}
              aria-pressed={isSelected}
              className={cn(
                "rounded-xl border p-2.5 text-left transition-colors",
                isSelected
                  ? "border-brand bg-brand-soft/65 text-foreground"
                  : "border-border bg-secondary/40 text-muted-foreground hover:bg-secondary/75 hover:text-foreground",
              )}
            >
              <div className="flex items-center justify-between gap-1 font-mono text-[11px] tabular">
                <span>{stage.timestamp}</span>
                <span className={cn("font-semibold", isSelected ? "text-brand" : "text-emerald-700")}>
                  {stage.badgeText}
                </span>
              </div>
              <div className="mt-1 truncate text-xs font-semibold text-foreground">{stage.shortLabel}</div>
            </button>
          );
        })}
      </div>

      {/* Hardware Console Readout */}
      <div className="mt-4 overflow-hidden rounded-xl border border-white/10 bg-console p-4 text-stone-200">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5 font-mono text-[11px]">
          <span className="min-w-0 break-words text-orange-400">{activeStage.logHeaderLeft}</span>
          <span className="min-w-0 break-words tabular text-emerald-400">{activeStage.logHeaderRight}</span>
        </div>
        <div className="mt-3 space-y-1.5 font-mono text-xs leading-relaxed text-stone-300">
          {activeStage.logLines.map((line) => (
            <div key={line} className="break-words">{line}</div>
          ))}
        </div>
        <div className="mt-4 grid gap-2 border-t border-white/10 pt-3 sm:grid-cols-3">
          {activeStage.metrics.map((m) => (
            <div key={m.label} className="flex items-center justify-between rounded-lg bg-white/5 px-3 py-1.5 font-mono text-[11px]">
              <span className="text-stone-400">{m.label}</span>
              <span className="font-medium text-stone-100">{m.value}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

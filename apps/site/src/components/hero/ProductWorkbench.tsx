import { useState } from "react";
import { HERO_PIPELINE_STAGES } from "../../data/site-content";
import { TabList, type TabDefinition } from "../ui/TabList";
import { E2ePanel } from "./E2ePanel";
import { PipelinePanel } from "./PipelinePanel";
import { PreviewPanel } from "./PreviewPanel";
import { extendTtl, INITIAL_TTL_MINUTES, type LogServiceFilter } from "./preview-state";

type WorkbenchTabId = "pipeline" | "e2e" | "preview";

const TABS: readonly TabDefinition<WorkbenchTabId>[] = [
  { id: "pipeline", label: "Factory Pipeline" },
  { id: "e2e", label: "Ephemeral E2E" },
  { id: "preview", label: "Live Preview" },
];

/**
 * Framed interactive demo with three product tabs. Panel state lives here, not
 * in the panels, because an inactive panel unmounts and must keep its state.
 */
export function ProductWorkbench() {
  const [activeTab, setActiveTab] = useState<WorkbenchTabId>("pipeline");
  const [selectedStageId, setSelectedStageId] = useState<string>(HERO_PIPELINE_STAGES[5]?.id ?? "human");
  const [ttlMinutes, setTtlMinutes] = useState<number>(INITIAL_TTL_MINUTES);
  const [isMainPinned, setIsMainPinned] = useState<boolean>(true);
  const [serviceFilter, setServiceFilter] = useState<LogServiceFilter>("all");

  const activeStage = HERO_PIPELINE_STAGES.find((s) => s.id === selectedStageId) ?? HERO_PIPELINE_STAGES[0];

  return (
    <div className="bp-console-frame mx-auto mt-10 max-w-5xl">
      <div className="overflow-hidden rounded-[13px] border border-border bg-card shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/55 px-4 py-2.5">
          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-1.5" aria-hidden>
              <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
              <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
              <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
            </div>
            <span className="font-mono text-xs font-medium text-muted-foreground">
              acme/checkout-platform · task #142
            </span>
          </div>

          <TabList
            tabs={TABS}
            activeTab={activeTab}
            onSelect={setActiveTab}
            idPrefix="wb"
            label="Product workbench tabs"
            className="flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-secondary p-0.5"
            tabClassName="shrink-0"
          />
        </div>

        {activeTab === "pipeline" && activeStage && (
          <PipelinePanel activeStage={activeStage} onSelectStage={setSelectedStageId} />
        )}
        {activeTab === "e2e" && <E2ePanel />}
        {activeTab === "preview" && (
          <PreviewPanel
            ttlMinutes={ttlMinutes}
            onExtendTtl={() => setTtlMinutes(extendTtl)}
            isMainPinned={isMainPinned}
            onToggleMainPinned={() => setIsMainPinned((v) => !v)}
            serviceFilter={serviceFilter}
            onServiceFilterChange={setServiceFilter}
          />
        )}
      </div>
    </div>
  );
}

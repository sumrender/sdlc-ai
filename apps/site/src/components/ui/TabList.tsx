import { useRef, type KeyboardEvent } from "react";
import { nextTabIndex } from "../../lib/tabs";
import { cn } from "../../lib/utils";

export interface TabDefinition<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

export interface TabListProps<Id extends string> {
  tabs: readonly TabDefinition<Id>[];
  activeTab: Id;
  onSelect: (id: Id) => void;
  /** Tabs get the DOM id `{idPrefix}-tab-{id}` and control `{idPrefix}-panel-{id}`. */
  idPrefix: string;
  label: string;
  className?: string;
  tabClassName?: string;
}

/** Horizontal WAI-ARIA tablist with roving tabindex; the caller renders the matching tabpanel. */
export function TabList<Id extends string>({
  tabs,
  activeTab,
  onSelect,
  idPrefix,
  label,
  className,
  tabClassName,
}: TabListProps<Id>) {
  const tabRefs = useRef(new Map<Id, HTMLButtonElement>());

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const nextIdx = nextTabIndex(event.key, idx, tabs.length);
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIdx];
    if (!nextTab) return;
    onSelect(nextTab.id);
    // Roving tabindex: focus has to follow the selection, otherwise it stays on
    // a tab that just became tabIndex=-1 and the next arrow key goes nowhere.
    tabRefs.current.get(nextTab.id)?.focus();
  };

  return (
    <div role="tablist" aria-label={label} className={className}>
      {tabs.map((tab, idx) => {
        const selected = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            id={`${idPrefix}-tab-${tab.id}`}
            ref={(node) => {
              if (node) tabRefs.current.set(tab.id, node);
              else tabRefs.current.delete(tab.id);
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={cn(
              tabClassName,
              "whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium transition-colors",
              selected ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

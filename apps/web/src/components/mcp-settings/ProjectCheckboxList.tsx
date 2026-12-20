import type { ProjectSummary } from "@sdlc-ai/shared";

/** Scrollable checkbox list for choosing the projects an MCP credential is scoped to. */
export function ProjectCheckboxList({
  projects,
  selectedIds,
  onToggle,
}: {
  projects: readonly ProjectSummary[];
  selectedIds: readonly string[];
  onToggle: (projectId: string) => void;
}) {
  return (
    <div className="mt-1 max-h-36 overflow-y-auto rounded-md border border-border p-2">
      {projects.map((p) => {
        const checked = selectedIds.includes(p.id);
        return (
          <label
            key={p.id}
            className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-secondary/50"
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={() => onToggle(p.id)}
              className="h-3.5 w-3.5 accent-primary"
            />
            <span className="truncate font-medium">{p.name}</span>
            <span className="ml-auto font-mono text-[10px] text-muted-foreground">{p.slug}</span>
          </label>
        );
      })}
    </div>
  );
}

/** Toggles `projectId` in `selected`, returning a new array. */
export function toggleProjectId(selected: readonly string[], projectId: string): string[] {
  return selected.includes(projectId) ? selected.filter((id) => id !== projectId) : [...selected, projectId];
}

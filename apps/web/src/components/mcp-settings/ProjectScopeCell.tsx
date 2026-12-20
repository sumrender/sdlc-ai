import type { ProjectSummary } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";

/** "All projects" or one badge per scoped project (slug, or short id when unknown). */
export function ProjectScopeCell({
  projectIds,
  projectById,
}: {
  projectIds: readonly string[] | null;
  projectById: ReadonlyMap<string, ProjectSummary>;
}) {
  if (projectIds === null) {
    return <span className="text-muted-foreground">All projects</span>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {projectIds.map((pid) => {
        const proj = projectById.get(pid);
        return (
          <Badge key={pid} variant="outline" className="font-mono text-[10px]">
            {proj ? proj.slug : pid.slice(0, 8)}
          </Badge>
        );
      })}
    </div>
  );
}

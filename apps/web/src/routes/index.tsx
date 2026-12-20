import { useEffect } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { Button } from "~/components/ui/button";
import { LAST_PROJECT_STORAGE_KEY } from "~/lib/query-keys";
import { useProjectsQuery } from "~/lib/settings-query";

export { LAST_PROJECT_STORAGE_KEY };

export const Route = createFileRoute("/")({
  component: IndexRedirectPage,
});

function IndexRedirectPage() {
  const navigate = useNavigate();
  const projectsQuery = useProjectsQuery();
  const projects = projectsQuery.data ?? [];
  const activeProjects = projects.filter((p) => p.archivedAt === null);

  useEffect(() => {
    const active = (projectsQuery.data ?? []).filter((p) => p.archivedAt === null);
    if (!projectsQuery.isSuccess || active.length === 0) return;
    const savedSlug = typeof window !== "undefined" ? window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) : null;
    const preferred =
      (savedSlug ? active.find((p) => p.slug === savedSlug) : undefined) ??
      active[0];
    if (preferred) {
      void navigate({ to: "/projects/$slug", params: { slug: preferred.slug }, replace: true });
    }
  }, [navigate, projectsQuery.data, projectsQuery.isSuccess]);

  if (projectsQuery.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading projects…</p>;
  }
  if (projectsQuery.isError) {
    return (
      <div className="p-6">
        <div
          role="alert"
          className="flex max-w-xl flex-col items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700"
        >
          <p>Could not load projects: {projectsQuery.error.message}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void projectsQuery.refetch()}
            disabled={projectsQuery.isFetching}
          >
            {projectsQuery.isFetching ? "Retrying…" : "Retry"}
          </Button>
        </div>
      </div>
    );
  }
  if (activeProjects.length === 0) {
    const archivedProjects = projects.filter((p) => p.archivedAt !== null);
    return (
      <div className="p-6">
        <div className="max-w-xl rounded-lg border border-border bg-card p-6">
          <h1 className="text-lg font-semibold tracking-tight">No active projects</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Create your first Project by connecting a GitHub repository and defining its components, pipeline stages, and deploy
            targets.
          </p>
          <div className="mt-4">
            <Button asChild size="sm">
              <Link to="/projects/new">
                <Plus /> Create your first Project
              </Link>
            </Button>
          </div>
          {archivedProjects.length > 0 && (
            <div className="mt-5 border-t border-border pt-4">
              <p className="text-xs font-medium text-muted-foreground">
                Archived projects ({archivedProjects.length})
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {archivedProjects.map((project) => (
                  <Link
                    key={project.id}
                    to="/projects/$slug"
                    params={{ slug: project.slug }}
                    className="inline-flex items-center rounded-md border border-border bg-secondary/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
                  >
                    {project.name}
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
  return <p className="p-6 text-sm text-muted-foreground">Opening project board…</p>;
}

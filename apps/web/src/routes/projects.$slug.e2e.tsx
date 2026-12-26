import { useEffect, useMemo } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { ProjectNavTabs } from "~/components/ProjectNavTabs";
import { E2eAvailabilityNotices } from "~/components/e2e/E2eAvailabilityNotices";
import { E2eRunsHeader } from "~/components/e2e/E2eRunsHeader";
import { E2eRunsSection } from "~/components/e2e/E2eRunsSection";
import { RunE2eDialog } from "~/components/e2e/RunE2eDialog";
import { useE2eLaunchForm } from "~/components/e2e/use-e2e-launch-form";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useProjectE2eRuns } from "~/lib/e2e-query";
import { rememberLastProject } from "~/lib/last-project";
import { useProjectSettings } from "~/lib/settings-query";

export const Route = createFileRoute("/projects/$slug/e2e")({
  validateSearch: (search: Record<string, unknown>): { launch?: boolean } => ({
    launch: search.launch === true || search.launch === "1" || search.launch === "true" ? true : undefined,
  }),
  component: ProjectE2ePage,
});

function ProjectE2ePage() {
  const { slug } = Route.useParams();
  const { launch } = Route.useSearch();
  const navigate = useNavigate();
  const settings = useProjectSettings(slug);
  const project = settings.data?.project ?? null;
  const runsQuery = useProjectE2eRuns(project?.id ?? "");
  const launchForm = useE2eLaunchForm(project?.id ?? "", slug);
  const { openForBranch } = launchForm;

  const verifiableComponentIds = useMemo(
    () => (settings.data?.project.config.components ?? []).filter((c) => Boolean(c.verify)).map((c) => c.id),
    [settings.data],
  );
  const hasVerifiableComponents = verifiableComponentIds.length > 0;

  useEffect(() => {
    rememberLastProject(slug);
  }, [slug]);

  const defaultBranch = project?.defaultBranch;
  const archivedAt = project?.archivedAt ?? null;

  useEffect(() => {
    if (!launch || !defaultBranch) return;
    if (hasVerifiableComponents && archivedAt === null) {
      openForBranch(defaultBranch);
    }
    void navigate({ to: "/projects/$slug/e2e", params: { slug }, search: {}, replace: true });
  }, [launch, defaultBranch, hasVerifiableComponents, archivedAt, openForBranch, navigate, slug]);

  const handleRefresh = () => {
    if (settings.isError) {
      void settings.refetch();
      return;
    }
    void runsQuery.refetch();
  };

  const isRefreshing = settings.isFetching || runsQuery.isFetching;

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <E2eRunsHeader
        slug={slug}
        project={project}
        isRefreshing={isRefreshing}
        refreshDisabled={isRefreshing || (!project && !settings.isError)}
        onRefresh={handleRefresh}
        runDisabled={!project || !hasVerifiableComponents || project.archivedAt !== null}
        onRun={() => {
          if (project) openForBranch(project.defaultBranch);
        }}
      />
      <ProjectNavTabs slug={slug} active="e2e" />

      {settings.isPending ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading {slug}…
        </div>
      ) : settings.isError || !project ? (
        <ErrorBanner
          size="sm"
          className="rounded-lg px-4 py-3"
          action={
            <Button variant="outline" size="sm" onClick={() => void settings.refetch()} disabled={settings.isFetching}>
              Retry
            </Button>
          }
        >
          Could not load project "{slug}": {settings.error?.message ?? "Not found"}
        </ErrorBanner>
      ) : (
        <>
          <E2eAvailabilityNotices
            slug={slug}
            archived={project.archivedAt !== null}
            hasVerifiableComponents={hasVerifiableComponents}
          />
          <E2eRunsSection slug={slug} runsQuery={runsQuery} />
          <RunE2eDialog
            form={launchForm}
            defaultBranch={project.defaultBranch}
            componentIds={verifiableComponentIds}
          />
        </>
      )}
    </div>
  );
}

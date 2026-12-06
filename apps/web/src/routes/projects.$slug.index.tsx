import { useEffect, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Check, Copy, ExternalLink, Loader2, Pin, PinOff } from "lucide-react";
import { KanbanBoard } from "~/components/KanbanBoard";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  useDemoteProjectMainPreviewMutation,
  useOpenProjectMainPreviewMutation,
  useProjectSettings,
} from "~/lib/settings-query";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

function formatHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export const Route = createFileRoute("/projects/$slug/")({
  component: ProjectBoardPage,
});

function ProjectBoardPage() {
  const { slug } = Route.useParams();
  const navigate = useNavigate();
  const settings = useProjectSettings(slug);
  const projectId = settings.data?.project.id ?? "";
  const openMainMutation = useOpenProjectMainPreviewMutation(projectId);
  const demoteMainMutation = useDemoteProjectMainPreviewMutation(projectId);
  const [copiedOrigin, setCopiedOrigin] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
    }
  }, [slug]);

  const openTask = (task: { id: string }) => void navigate({ to: "/tasks/$id", params: { id: task.id } });

  if (settings.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading {slug}…</p>;
  }
  if (settings.isError) {
    return (
      <div className="p-6">
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Could not load project "{slug}": {settings.error.message}
        </p>
      </div>
    );
  }

  const { project, activeTaskCount, maxConcurrentTasks, orgActiveTaskCount, maxOrgConcurrentTasks, mainPreview } =
    settings.data;
  const subtitle = `${project.owner}/${project.repo} (${project.defaultBranch}) · ${activeTaskCount} of ${maxConcurrentTasks} project slots · ${orgActiveTaskCount} of ${maxOrgConcurrentTasks} org slots · ${project.config.pipeline.length} pipeline stages · live over SSE.`;

  const mainUrl = mainPreview?.mainUrl ?? null;
  const pinnedPreview = mainPreview?.preview ?? null;

  const handleOpenMain = async () => {
    const win = window.open("about:blank", "_blank");
    try {
      const session = await openMainMutation.mutateAsync();
      if (win) {
        win.opener = null;
        win.location.href = session.url;
      } else {
        window.open(session.url, "_blank", "noopener,noreferrer");
      }
    } catch {
      win?.close();
    }
  };

  const handleCopyOrigin = async () => {
    if (!mainUrl) return;
    try {
      const origin = new URL(mainUrl).origin;
      await navigator.clipboard.writeText(origin);
      setCopiedOrigin(true);
      setTimeout(() => setCopiedOrigin(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <span>{project.name}</span>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">Board</span>
          </nav>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-medium tracking-[-0.025em]">{project.name}</h1>
            <Link
              to="/projects/$slug/e2e"
              params={{ slug }}
              className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              E2E Runs
            </Link>
            <Link
              to="/projects/$slug/settings"
              params={{ slug }}
              className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              Settings
            </Link>
          </div>
          <p className="mt-1 text-[13px] text-muted-foreground">{subtitle}</p>
        </div>
      </header>
      {project.archivedAt !== null && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          <span>This project is archived. New tasks cannot be created or started until you restore it.</span>
          <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
            Open Settings to restore
          </Link>
        </div>
      )}
      {project.config.preview?.enabled && mainUrl && (
        <div
          data-testid="project-main-preview-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <Badge variant={pinnedPreview ? "info" : "secondary"} className="gap-1">
              <Pin className="h-3 w-3" aria-hidden />
              Main Preview
            </Badge>
            <span className="font-mono text-xs text-foreground" title={mainUrl}>
              {formatHost(mainUrl)}
            </span>
            {pinnedPreview ? (
              <span className="text-xs text-muted-foreground">
                pinned to{" "}
                <Link
                  to="/tasks/$id"
                  params={{ id: pinnedPreview.taskId }}
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                >
                  {mainPreview?.taskTitle ?? pinnedPreview.branchName}
                </Link>
                {pinnedPreview.status === "STARTING" ? " (starting…)" : ""}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                Not pinned — promote any active task preview to serve it here
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pinnedPreview ? (
              <>
                {pinnedPreview.status === "RUNNING" && (
                  <Button
                    size="sm"
                    onClick={() => void handleOpenMain()}
                    disabled={openMainMutation.isPending || demoteMainMutation.isPending}
                  >
                    {openMainMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    )}
                    Open Main Preview
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => demoteMainMutation.mutate()}
                  disabled={openMainMutation.isPending || demoteMainMutation.isPending}
                >
                  <PinOff className="h-3.5 w-3.5" aria-hidden />
                  Unpin
                </Button>
              </>
            ) : (
              <Button size="sm" variant="outline" onClick={() => void handleCopyOrigin()}>
                {copiedOrigin ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                {copiedOrigin ? "Copied Origin" : "Copy Origin"}
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <KanbanBoard projectId={project.id} projectSlug={slug} onOpenTask={openTask} />
      </div>
    </div>
  );
}

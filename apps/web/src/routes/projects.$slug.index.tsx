import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Play, Plus, RotateCcw } from "lucide-react";
import { KanbanBoard } from "~/components/KanbanBoard";
import { NewTaskDialog } from "~/components/NewTaskDialog";
import { ProjectNavTabs } from "~/components/ProjectNavTabs";
import { ProjectPreviewBar } from "~/components/ProjectPreviewBar";
import { Button } from "~/components/ui/button";
import type { EventStreamStatus } from "~/lib/event-stream";
import { useProjectSettings } from "~/lib/settings-query";
import { cn } from "~/lib/utils";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

export const Route = createFileRoute("/projects/$slug/")({
  component: ProjectBoardPage,
});

function LiveStatusIndicator({ status }: { status: EventStreamStatus }) {
  const isLive = status === "open";
  const isClosed = status === "closed";
  const label = isLive
    ? "Live"
    : status === "reconnecting"
      ? "Reconnecting…"
      : isClosed
        ? "Offline"
        : "Connecting…";

  return (
    <span
      className="inline-flex items-center gap-1.5 font-medium text-foreground"
      title={isLive ? "Receiving live board updates" : label}
    >
      <span
        aria-hidden
        className={cn(
          "inline-block h-2 w-2 rounded-full",
          isLive && "bg-emerald-500",
          !isLive && !isClosed && "bg-amber-500 animate-pulse",
          isClosed && "bg-red-500",
        )}
      />
      <span>{label}</span>
    </span>
  );
}

function ProjectBoardPage() {
  const { slug } = Route.useParams();
  const settings = useProjectSettings(slug);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [streamStatus, setStreamStatus] = useState<EventStreamStatus>("connecting");

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
    }
  }, [slug]);

  if (settings.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading {slug}…</p>;
  }
  if (settings.isError) {
    return (
      <div className="p-6">
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          <span>
            Could not load project "{slug}": {settings.error.message}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={() => void settings.refetch()}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const { project, activeTaskCount, maxConcurrentTasks, orgActiveTaskCount, maxOrgConcurrentTasks, mainPreview } =
    settings.data;
  const subtitle = `${project.owner}/${project.repo} (${project.defaultBranch}) · ${activeTaskCount} of ${maxConcurrentTasks} project slots · ${orgActiveTaskCount} of ${maxOrgConcurrentTasks} org slots · ${project.config.pipeline.length} pipeline stages`;

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <span>{project.name}</span>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">Board</span>
          </nav>
          <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">{project.name}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-muted-foreground">
            <span>{subtitle}</span>
            <span aria-hidden>·</span>
            <LiveStatusIndicator status={streamStatus} />
          </p>
        </div>
        {project.archivedAt === null && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => setNewTaskOpen(true)}
              aria-label="Add task to project"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              New Task
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/projects/$slug/e2e" params={{ slug }} search={{ launch: true }}>
                <Play className="h-3.5 w-3.5" aria-hidden />
                Run E2E
              </Link>
            </Button>
          </div>
        )}
      </header>
      <ProjectNavTabs slug={slug} active="board" />
      {project.archivedAt !== null && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          <span>This project is archived. New tasks cannot be created or started until you restore it.</span>
          <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
            Open Settings to restore
          </Link>
        </div>
      )}
      {project.config.preview?.enabled && (
        <ProjectPreviewBar project={project} mainPreview={mainPreview ?? null} />
      )}
      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <KanbanBoard
          projectId={project.id}
          projectSlug={slug}
          projectSettings={settings.data}
          onAddTask={project.archivedAt === null ? () => setNewTaskOpen(true) : undefined}
          onStreamStatusChange={setStreamStatus}
        />
      </div>
      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        defaultProjectId={project.archivedAt === null ? project.id : undefined}
      />
    </div>
  );
}

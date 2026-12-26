import { useEffect, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Loader2, Pencil, RefreshCw, X } from "lucide-react";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { ProjectNavTabs } from "~/components/ProjectNavTabs";
import { SettingsContent } from "~/components/project-settings/SettingsContent";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { rememberLastProject } from "~/lib/last-project";
import { useProjectSettings } from "~/lib/settings-query";
import { cn } from "~/lib/utils";

export const Route = createFileRoute("/projects/$slug/settings")({
  validateSearch: (search: Record<string, unknown>): { action?: string } => ({
    action: typeof search.action === "string" ? search.action : undefined,
  }),
  component: ProjectSettingsPage,
});

function ProjectSettingsPage() {
  const { slug } = Route.useParams();
  const { action } = Route.useSearch();
  const navigate = useNavigate();
  const query = useProjectSettings(slug);
  const [editing, setEditing] = useState(action === "edit-secrets");
  const [saving, setSaving] = useState(false);
  const [unsavedSecret, setUnsavedSecret] = useState(false);
  const [discardRequest, setDiscardRequest] = useState<ConfirmRequest | null>(null);

  const exitEditMode = () => {
    setUnsavedSecret(false);
    setEditing(false);
    if (action) {
      void navigate({
        to: "/projects/$slug/settings",
        params: { slug },
        search: {},
        replace: true,
      });
    }
  };

  const enterEditSecrets = () => {
    setEditing(true);
    if (typeof window !== "undefined") {
      requestAnimationFrame(() => {
        document.getElementById("secrets")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  };

  useEffect(() => {
    setEditing(action === "edit-secrets");
    rememberLastProject(slug);
  }, [slug, action]);

  useEffect(() => {
    if (!query.data || typeof window === "undefined") return;
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    const el = document.getElementById(hash);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [query.data, editing]);

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Link to="/projects/$slug" params={{ slug }} className="hover:text-foreground hover:underline">
              {query.data?.project.name ?? slug}
            </Link>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">Settings</span>
          </nav>
          <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">Settings</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            Project settings, pipeline stages, components, deploy targets, and encrypted secrets.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {query.data && (
            <Button
              variant={editing ? "secondary" : "default"}
              size="sm"
              disabled={editing && saving}
              onClick={() => {
                if (editing && unsavedSecret) {
                  setDiscardRequest({
                    title: "Discard unsaved secret?",
                    description:
                      "A secret name or value is typed in but has not been saved. Leaving edit mode discards it.",
                    confirmLabel: "Discard and leave",
                    run: async () => {
                      exitEditMode();
                    },
                  });
                  return;
                }
                if (editing) {
                  exitEditMode();
                } else {
                  setEditing(true);
                }
              }}
            >
              {editing ? (
                <>
                  <X aria-hidden /> Cancel editing
                </>
              ) : (
                <>
                  <Pencil aria-hidden /> Edit Project
                </>
              )}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCw className={cn(query.isFetching && "animate-spin")} aria-hidden /> Refresh
          </Button>
        </div>
      </header>
      <ProjectNavTabs slug={slug} active="settings" />

      {query.isPending && (
        <div role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          <span>Loading project settings…</span>
        </div>
      )}
      {query.isError && (
        <ErrorBanner size="sm" className="rounded-lg">
          Could not read the Project: {query.error.message}
        </ErrorBanner>
      )}
      {query.data && (
        <SettingsContent
          key={query.data.project.id}
          settings={query.data}
          editing={editing}
          onDoneEditing={exitEditMode}
          onEditSecrets={enterEditSecrets}
          onSavingChange={setSaving}
          onUnsavedSecretChange={setUnsavedSecret}
        />
      )}
      <ConfirmDialog request={discardRequest} onClose={() => setDiscardRequest(null)} testId="project-discard-confirm" />
    </div>
  );
}

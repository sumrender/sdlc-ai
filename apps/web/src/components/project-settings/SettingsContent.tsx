import { useEffect, useState } from "react";
import { Archive, RotateCcw } from "lucide-react";
import type { ProjectSettings, UpdateProjectInputRaw } from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { DeleteProjectDialog } from "~/components/DeleteProjectDialog";
import { ProjectForm } from "~/components/ProjectForm";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useArchiveProject, useRestoreProject, useUpdateProject } from "~/lib/settings-query";
import { formatDateTime } from "~/lib/task-detail";
import { SettingsView } from "./SettingsView";

/** Archived banner plus either the edit form or the read-only view, with archive/delete dialogs. */
export function SettingsContent({
  settings,
  editing,
  onDoneEditing,
  onEditSecrets,
  onSavingChange,
  onUnsavedSecretChange,
}: {
  settings: ProjectSettings;
  editing: boolean;
  onDoneEditing: () => void;
  onEditSecrets: () => void;
  /** Lets the page header disable "Cancel editing" while the save is in flight. */
  onSavingChange: (saving: boolean) => void;
  onUnsavedSecretChange: (unsaved: boolean) => void;
}) {
  const { project } = settings;
  const updateProject = useUpdateProject(project.id);
  const archiveProject = useArchiveProject(project.id);
  const restoreProject = useRestoreProject(project.id);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState<ConfirmRequest | null>(null);

  const saving = updateProject.isPending;
  useEffect(() => {
    onSavingChange(saving);
    return () => onSavingChange(false);
  }, [onSavingChange, saving]);

  const resetUpdate = updateProject.reset;
  useEffect(() => {
    if (!editing) {
      resetUpdate();
    }
  }, [editing, resetUpdate]);

  const handleUpdate = (input: UpdateProjectInputRaw) => {
    updateProject.mutate(input, {
      onSuccess: () => onDoneEditing(),
    });
  };

  const handleRequestArchive = () => {
    setArchiveConfirm({
      title: "Archive this project?",
      description: (
        <>
          Archiving <span className="font-medium text-foreground">{project.name}</span> hides it from active views and
          blocks new tasks and task starts until you restore it. Historical tasks, runs, and artifacts remain intact.
        </>
      ),
      confirmLabel: "Archive Project",
      pendingLabel: "Archiving…",
      destructive: false,
      run: () => archiveProject.mutateAsync(),
    });
  };

  return (
    <>
      {project.archivedAt !== null && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <div className="flex items-start gap-2.5">
            <Archive className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden />
            <div>
              <p className="font-medium">Project archived</p>
              <p className="text-xs text-amber-800">
                Archived {formatDateTime(project.archivedAt)}. Task creation and starts are blocked until restored.
              </p>
            </div>
          </div>
          <Button size="sm" variant="outline" onClick={() => restoreProject.mutate()} disabled={restoreProject.isPending}>
            <RotateCcw aria-hidden /> {restoreProject.isPending ? "Restoring…" : "Restore Project"}
          </Button>
        </div>
      )}
      {restoreProject.isError && (
        <ErrorBanner className="rounded-lg">Could not restore project: {restoreProject.error.message}</ErrorBanner>
      )}

      {editing ? (
        <ProjectForm
          key={project.id}
          mode="edit"
          initial={settings}
          submitting={updateProject.isPending}
          submitError={updateProject.isError ? updateProject.error.message : null}
          onSubmit={handleUpdate}
          onUnsavedSecretChange={onUnsavedSecretChange}
          onCancel={() => {
            updateProject.reset();
            onDoneEditing();
          }}
        />
      ) : (
        <SettingsView
          settings={settings}
          onEditSecrets={onEditSecrets}
          onArchive={handleRequestArchive}
          archiving={archiveProject.isPending}
          archiveError={archiveProject.isError ? archiveProject.error.message : null}
          onOpenDelete={() => setDeleteOpen(true)}
        />
      )}

      <ConfirmDialog request={archiveConfirm} onClose={() => setArchiveConfirm(null)} testId="project-archive-confirm" />
      <DeleteProjectDialog project={project} open={deleteOpen} onOpenChange={setDeleteOpen} />
    </>
  );
}

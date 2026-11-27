import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CreateTaskSchema, DUPLICATE_TASK_ERROR_CODE } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { useApi } from "~/lib/api-context";
import { upsertTask } from "~/lib/board-query";
import { ApiRequestError } from "~/lib/api";
import { projectsQueryKey, useProjectsQuery } from "~/lib/settings-query";

export function NewTaskDialog({
  open,
  onOpenChange,
  defaultProjectId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultProjectId?: string;
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const projectsQuery = useProjectsQuery();
  const activeProjects = (projectsQuery.data ?? []).filter((p) => p.archivedAt === null);
  const [projectId, setProjectId] = useState(defaultProjectId ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [issueRef, setIssueRef] = useState("");
  const [pullRef, setPullRef] = useState("");
  const [force, setForce] = useState(false);

  useEffect(() => {
    if (open && defaultProjectId) {
      setProjectId(defaultProjectId);
    }
  }, [open, defaultProjectId]);

  const effectiveProjectId =
    (projectId && activeProjects.some((p) => p.id === projectId) ? projectId : undefined) ??
    defaultProjectId ??
    activeProjects[0]?.id ??
    "";
  const usingExisting = pullRef.trim().length > 0 || issueRef.trim().length > 0;
  const buildInput = (forceOverride?: boolean) =>
    CreateTaskSchema.safeParse({
      projectId: effectiveProjectId,
      title: title || undefined,
      description,
      issueRef: issueRef.trim() || undefined,
      pullRef: pullRef.trim() || undefined,
      force: (forceOverride ?? force) || undefined,
    });
  const parsed = buildInput();

  const create = useMutation({
    mutationFn: (forceOverride?: boolean) => {
      const check = buildInput(forceOverride);
      if (!check.success) throw new Error(check.error.issues[0]?.message ?? "Title is required");
      return client.createTask(check.data);
    },
    onSuccess: (task) => {
      upsertTask(queryClient, task);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      setTitle("");
      setDescription("");
      setIssueRef("");
      setPullRef("");
      setForce(false);
      onOpenChange(false);
    },
  });
  const isDuplicate = create.error instanceof ApiRequestError && create.error.code === DUPLICATE_TASK_ERROR_CODE;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setForce(false);
      create.reset();
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate(undefined);
          }}
        >
          <DialogHeader>
            <DialogTitle>New Task</DialogTitle>
            <DialogDescription>
              A GitHub Issue is opened when the Task is created (if configured). Paste an existing issue or PR to work on it instead — title
              and description are copied from GitHub.
            </DialogDescription>
          </DialogHeader>
          {activeProjects.length > 0 && (
            <div className="grid gap-2">
              <Label htmlFor="new-task-project">Project</Label>
              <select
                id="new-task-project"
                value={effectiveProjectId}
                onChange={(e) => setProjectId(e.target.value)}
                disabled={activeProjects.length <= 1}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
              >
                {activeProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.owner}/{p.repo})
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="new-task-issue">Existing GitHub Issue (optional)</Label>
            <Input
              id="new-task-issue"
              value={issueRef}
              onChange={(e) => setIssueRef(e.target.value)}
              placeholder="#123 or https://github.com/owner/repo/issues/123"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-task-pr">Existing PR (optional, wins over issue)</Label>
            <Input
              id="new-task-pr"
              value={pullRef}
              onChange={(e) => setPullRef(e.target.value)}
              placeholder="#124 or https://github.com/owner/repo/pull/124"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-task-title">Title</Label>
            <Input
              id="new-task-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              autoFocus={!usingExisting}
              disabled={usingExisting}
              placeholder={usingExisting ? "Copied from GitHub on create" : undefined}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="new-task-description">Description</Label>
            <Textarea
              id="new-task-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={5}
              disabled={usingExisting}
              placeholder={usingExisting ? "Copied from GitHub on create" : undefined}
            />
          </div>
          {create.error && (
            <p className="text-sm text-red-600">
              {create.error.message}
              {isDuplicate && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="ml-2"
                  disabled={create.isPending}
                  onClick={() => {
                    setForce(true);
                    create.mutate(true);
                  }}
                >
                  A task already exists — create anyway
                </Button>
              )}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!parsed.success || create.isPending}>
              {create.isPending ? "Creating…" : "Create Task"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

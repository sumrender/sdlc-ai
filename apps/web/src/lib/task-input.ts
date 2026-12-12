import { CreateTaskSchema } from "@sdlc-ai/shared";

export interface NewTaskDraft {
  projectId: string;
  title: string;
  description: string;
  issueRef: string;
  pullRef: string;
  force: boolean;
}

/** True when the Task is created from an existing GitHub issue or pull request. */
export function draftUsesExistingRef(draft: Pick<NewTaskDraft, "issueRef" | "pullRef">): boolean {
  return draft.pullRef.trim().length > 0 || draft.issueRef.trim().length > 0;
}

/**
 * Validates the New Task form. When an issue/PR reference is given the title
 * and description inputs are disabled ("Copied from GitHub on create"), so
 * whatever was typed there before must not be sent: the API would otherwise
 * prefer the stale text over the GitHub content.
 */
export function parseNewTaskDraft(draft: NewTaskDraft) {
  const usingExisting = draftUsesExistingRef(draft);
  return CreateTaskSchema.safeParse({
    projectId: draft.projectId,
    title: usingExisting ? undefined : draft.title || undefined,
    description: usingExisting ? "" : draft.description,
    issueRef: draft.issueRef.trim() || undefined,
    pullRef: draft.pullRef.trim() || undefined,
    force: draft.force || undefined,
  });
}

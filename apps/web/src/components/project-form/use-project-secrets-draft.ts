import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { SecretNameSchema } from "@sdlc-ai/shared";
import { useDeleteProjectSecret, useUpsertProjectSecret } from "~/lib/settings-query";

export interface DraftSecretRow {
  id: string;
  name: string;
  value: string;
}

export interface UseProjectSecretsDraftOptions {
  isEdit: boolean;
  /** Existing project (edit mode); secrets are saved straight to it instead of being staged. */
  projectId: string | undefined;
  projectSlug: string | undefined;
  /** Reports whether a secret name/value is typed in but not yet saved. */
  onUnsavedSecretChange?: (unsaved: boolean) => void;
  /** Clears the form-level validation error (discarding a draft resolves it). */
  onClearValidationError: () => void;
}

export interface ProjectSecretsDraft {
  isEdit: boolean;
  draftSecrets: DraftSecretRow[];
  removeDraftSecret: (id: string) => void;
  newSecretName: string;
  setNewSecretName: (name: string) => void;
  newSecretValue: string;
  setNewSecretValue: (value: string) => void;
  secretError: string | null;
  setSecretError: (error: string | null) => void;
  secretValueInputRef: RefObject<HTMLInputElement | null>;
  upsertSecret: ReturnType<typeof useUpsertProjectSecret>;
  deleteSecret: ReturnType<typeof useDeleteProjectSecret>;
  hasUnsavedSecret: boolean;
  prefillSecretName: (secretName: string) => void;
  discardSecretDraft: () => void;
  handleSecretKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  saveSecret: () => void;
}

/**
 * Write-only secret draft state for the project form: the add/rotate inputs,
 * staged secrets (create mode), save/delete mutations (edit mode), and the
 * unsaved-draft guard (parent notification + beforeunload prompt).
 */
export function useProjectSecretsDraft({
  isEdit,
  projectId,
  projectSlug,
  onUnsavedSecretChange,
  onClearValidationError,
}: UseProjectSecretsDraftOptions): ProjectSecretsDraft {
  const secretValueInputRef = useRef<HTMLInputElement | null>(null);
  const [draftSecrets, setDraftSecrets] = useState<DraftSecretRow[]>([]);
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [secretError, setSecretError] = useState<string | null>(null);

  const upsertSecret = useUpsertProjectSecret(projectId ?? "", projectSlug);
  const deleteSecret = useDeleteProjectSecret(projectId ?? "", projectSlug);

  const prefillSecretName = (secretName: string) => {
    setNewSecretName(secretName);
    setSecretError(null);
    requestAnimationFrame(() => {
      secretValueInputRef.current?.focus();
    });
  };

  // A secret typed into the name/value fields but not yet saved (edit) or
  // staged (create). It is not part of the project form's payload, so
  // submitting or leaving would silently drop it.
  const hasUnsavedSecret = newSecretName.trim().length > 0 || newSecretValue.length > 0;
  const reportUnsavedSecret = onUnsavedSecretChange;
  useEffect(() => {
    reportUnsavedSecret?.(hasUnsavedSecret);
  }, [hasUnsavedSecret, reportUnsavedSecret]);
  useEffect(() => () => reportUnsavedSecret?.(false), [reportUnsavedSecret]);

  useEffect(() => {
    if (!hasUnsavedSecret) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedSecret]);

  const discardSecretDraft = () => {
    setNewSecretName("");
    setNewSecretValue("");
    setSecretError(null);
    onClearValidationError();
  };

  /** Enter in a secret field saves that secret; it must never submit the project form around it. */
  const handleSecretKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (upsertSecret.isPending) return;
    saveSecret();
  };

  const saveSecret = () => {
    // Secret names are case-sensitive and referenced verbatim from the
    // project config, so the name is validated as typed, never re-cased.
    const cleanName = newSecretName.trim();
    const nameParsed = SecretNameSchema.safeParse(cleanName);
    if (!nameParsed.success) {
      setSecretError(nameParsed.error.issues[0]?.message ?? "Invalid secret name");
      return;
    }
    if (!newSecretValue) {
      setSecretError("Secret value cannot be empty");
      return;
    }
    setSecretError(null);
    if (isEdit) {
      upsertSecret.mutate(
        { name: cleanName, input: { value: newSecretValue } },
        {
          onSuccess: () => {
            setNewSecretName("");
            setNewSecretValue("");
          },
          onError: (err) => setSecretError(err.message),
        },
      );
      return;
    }
    setDraftSecrets((prev) => [
      ...prev.filter((r) => r.name !== cleanName),
      { id: crypto.randomUUID(), name: cleanName, value: newSecretValue },
    ]);
    setNewSecretName("");
    setNewSecretValue("");
  };

  const removeDraftSecret = (id: string) => setDraftSecrets((prev) => prev.filter((r) => r.id !== id));

  return {
    isEdit,
    draftSecrets,
    removeDraftSecret,
    newSecretName,
    setNewSecretName,
    newSecretValue,
    setNewSecretValue,
    secretError,
    setSecretError,
    secretValueInputRef,
    upsertSecret,
    deleteSecret,
    hasUnsavedSecret,
    prefillSecretName,
    discardSecretDraft,
    handleSecretKeyDown,
    saveSecret,
  };
}

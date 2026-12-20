import { Link } from "@tanstack/react-router";
import { AlertTriangle, KeyRound, Plus, Trash2 } from "lucide-react";
import type { SecretMeta } from "@sdlc-ai/shared";
import type { ConfirmRequest } from "~/components/ConfirmDialog";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { formatDateTime } from "~/lib/task-detail";
import { Field } from "./Field";
import type { ProjectSecretsDraft } from "./use-project-secrets-draft";

export interface ProjectSecretsSectionProps {
  secrets: ProjectSecretsDraft;
  /** Project-level secrets already saved (edit mode). */
  existingSecrets: readonly SecretMeta[];
  /** Organization secrets inherited by the project. */
  orgSecrets: readonly SecretMeta[];
  orgSecretNames: ReadonlySet<string>;
  /** Secrets referenced by the manifest that are not configured anywhere yet. */
  missingSecretRefs: readonly string[];
  onRequestConfirm: (request: ConfirmRequest) => void;
}

/** Write-only encrypted secrets: inherited org secrets, missing refs, saved/staged secrets and the add/rotate row. */
export function ProjectSecretsSection({
  secrets,
  existingSecrets,
  orgSecrets,
  orgSecretNames,
  missingSecretRefs,
  onRequestConfirm,
}: ProjectSecretsSectionProps) {
  const {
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
  } = secrets;

  return (
    <Section
      id="secrets"
      title="Write-Only Encrypted Secrets"
      aside={
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <KeyRound className="h-3.5 w-3.5" aria-hidden /> Encrypted with AES-256-GCM
        </span>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Reference secrets in config commands, env files, providers, or deploy targets using{" "}
          <span className="font-mono">${"{{ secrets.NAME }}"}</span>. Values are encrypted at rest and never returned in full.
        </p>

        {orgSecrets.length > 0 && (
          <div className="rounded-lg border border-border bg-secondary/30 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                Inherited from organization ({orgSecrets.length})
              </span>
              <Link to="/settings/org" className="text-blue-700 hover:underline">
                Manage org secrets
              </Link>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {orgSecrets.map((sec) => (
                <Badge key={sec.name} variant="info" className="font-mono text-[10px]">
                  {sec.name} ({sec.hint})
                </Badge>
              ))}
            </div>
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              Already available to tasks in this project. Adding a secret with the same name below overrides the org value for this project only.
            </p>
          </div>
        )}

        {missingSecretRefs.length > 0 && (
          <div
            role="alert"
            data-testid="missing-secrets-warning"
            className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
          >
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />
              <span>Missing secrets referenced in config ({missingSecretRefs.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {missingSecretRefs.map((refName) => (
                <button
                  key={refName}
                  type="button"
                  onClick={() => prefillSecretName(refName)}
                  className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                  title={`Pre-fill ${refName} below`}
                >
                  <Plus className="h-3 w-3" aria-hidden /> {refName}
                </button>
              ))}
            </div>
          </div>
        )}

        {isEdit && existingSecrets.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/50 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 font-semibold">Name</th>
                  <th className="px-3 py-2 font-semibold">Saved hint</th>
                  <th className="px-3 py-2 font-semibold">Updated</th>
                  <th className="px-3 py-2 text-right font-semibold">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {existingSecrets.map((secret) => (
                  <tr key={secret.name}>
                    <td className="px-3 py-2 font-mono font-medium">
                      {secret.name}{" "}
                      {orgSecretNames.has(secret.name) && (
                        <Badge variant="warning" className="ml-1 text-[10px]">
                          Overrides org
                        </Badge>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">{secret.hint}</td>
                    <td className="px-3 py-2 text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => prefillSecretName(secret.name)}
                          title={`Rotate ${secret.name}`}
                        >
                          Rotate
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={deleteSecret.isPending || upsertSecret.isPending}
                          onClick={() => {
                            setSecretError(null);
                            onRequestConfirm({
                              title: "Delete project secret",
                              description: (
                                <>
                                  Permanently delete{" "}
                                  <span className="font-mono font-medium text-foreground">{secret.name}</span> from this
                                  project? Tasks and previews that reference it will fail until it is set again
                                  {orgSecretNames.has(secret.name) ? " (the organization secret of the same name applies instead)" : ""}
                                  . This cannot be undone.
                                </>
                              ),
                              confirmLabel: "Delete secret",
                              pendingLabel: "Deleting…",
                              run: () => deleteSecret.mutateAsync(secret.name),
                            });
                          }}
                          aria-label={`Delete secret ${secret.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-red-600" aria-hidden />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!isEdit && draftSecrets.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {draftSecrets.map((row) => (
              <li key={row.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-1.5 text-xs">
                <div className="flex items-center gap-3">
                  <span className="font-mono font-medium">{row.name}</span>
                  <span className="font-mono text-muted-foreground">
                    {row.value.length <= 4 ? "****" : `••••${row.value.slice(-4)}`}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => removeDraftSecret(row.id)}
                  aria-label={`Remove staged secret ${row.name}`}
                >
                  <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-red-600" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="grid items-end gap-2 sm:grid-cols-[14rem_1fr_auto]">
          <Field label={isEdit ? "Add or rotate secret" : "Secret name"} htmlFor="pf-sec-name">
            <Input
              id="pf-sec-name"
              data-testid="project-secret-name-input"
              value={newSecretName}
              onChange={(e) => setNewSecretName(e.target.value)}
              onKeyDown={handleSecretKeyDown}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="NPM_TOKEN"
              className="font-mono text-xs"
            />
          </Field>
          <Field label="Secret value" htmlFor="pf-sec-val">
            <Input
              ref={secretValueInputRef}
              id="pf-sec-val"
              data-testid="project-secret-value-input"
              type="password"
              autoComplete="off"
              value={newSecretValue}
              onChange={(e) => setNewSecretValue(e.target.value)}
              onKeyDown={handleSecretKeyDown}
              placeholder="Paste secret value"
              className="font-mono text-xs"
            />
          </Field>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="project-secret-save-btn"
            disabled={!newSecretName.trim() || !newSecretValue || upsertSecret.isPending}
            onClick={saveSecret}
          >
            <Plus aria-hidden /> {isEdit ? (upsertSecret.isPending ? "Saving…" : "Save secret") : "Stage secret"}
          </Button>
        </div>
        {hasUnsavedSecret && (
          <p className="flex flex-wrap items-center gap-2 text-[11px] text-amber-800" data-testid="project-secret-unsaved-hint">
            <span>
              Not saved yet. Press Enter or click {isEdit ? "Save secret" : "Stage secret"} to keep it.
            </span>
            <button
              type="button"
              onClick={discardSecretDraft}
              className="font-medium underline underline-offset-2 hover:text-amber-950"
              data-testid="project-secret-discard-btn"
            >
              Discard
            </button>
          </p>
        )}
        {secretError && (
          <p role="alert" className="text-xs text-red-600">
            {secretError}
          </p>
        )}
      </div>
    </Section>
  );
}

import { useRef, useState, type FormEvent } from "react";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { SecretNameSchema } from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useDeleteOrgSecret, useOrgSecrets, useUpsertOrgSecret } from "~/lib/org-query";
import { formatDateTime } from "~/lib/task-detail";

export function OrgSecretsSection({ orgId, isAdmin }: { orgId: string; isAdmin: boolean }) {
  const secretsQuery = useOrgSecrets(orgId);
  const upsertSecret = useUpsertOrgSecret(orgId);
  const deleteSecret = useDeleteOrgSecret(orgId);

  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const valueInputRef = useRef<HTMLInputElement>(null);

  const selectSecretName = (secretName: string) => {
    setName(secretName);
    valueInputRef.current?.focus();
  };

  const secrets = secretsQuery.data?.secrets ?? [];

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    const parsed = SecretNameSchema.safeParse(cleanName);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid secret name");
      return;
    }
    if (!value) {
      setError("Secret value cannot be empty");
      return;
    }
    upsertSecret.mutate(
      { name: cleanName, input: { value } },
      {
        onSuccess: () => {
          setName("");
          setValue("");
        },
        onError: (err) => setError(err.message),
      },
    );
  };

  return (
    <Section
      id="secrets"
      title="Organization Secrets Vault"
      aside={
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <KeyRound className="h-3.5 w-3.5" aria-hidden />
          Envelope-encrypted · inherited by all projects
        </span>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          Store shared LLM keys or tokens (such as{" "}
          {isAdmin ? (
            <button
              type="button"
              onClick={() => selectSecretName("ANTHROPIC_API_KEY")}
              className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] hover:text-foreground"
            >
              ANTHROPIC_API_KEY
            </button>
          ) : (
            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">ANTHROPIC_API_KEY</span>
          )}{" "}
          or{" "}
          {isAdmin ? (
            <button
              type="button"
              onClick={() => selectSecretName("OPENCODE_API_KEY")}
              className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] hover:text-foreground"
            >
              OPENCODE_API_KEY
            </button>
          ) : (
            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">OPENCODE_API_KEY</span>
          )}
          ) once for your organization. Individual projects can override any key in Project Settings.
        </p>

        {secretsQuery.isPending ? (
          <p className="text-xs text-muted-foreground">Loading organization secrets…</p>
        ) : secretsQuery.isError ? (
          <p role="alert" className="text-xs text-red-600">
            Could not load organization secrets: {secretsQuery.error.message}
          </p>
        ) : secrets.length === 0 ? (
          <p className="text-xs text-muted-foreground">No organization secrets stored yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-xs" data-testid="org-secrets-table">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 font-semibold">Name</th>
                  <th className="px-3 py-2 font-semibold">Hint</th>
                  <th className="px-3 py-2 font-semibold">Updated</th>
                  {isAdmin && <th className="px-3 py-2 text-right font-semibold">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {secrets.map((sec) => (
                  <tr key={sec.name}>
                    <td className="px-3 py-2 font-mono font-medium">{sec.name}</td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">{sec.hint}</td>
                    <td className="px-3 py-2 text-muted-foreground">{formatDateTime(sec.updatedAt)}</td>
                    {isAdmin && (
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => selectSecretName(sec.name)}
                          >
                            Rotate
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete org secret ${sec.name}`}
                            disabled={deleteSecret.isPending || upsertSecret.isPending}
                            onClick={() => {
                              setError(null);
                              setConfirm({
                                title: "Delete organization secret",
                                description: (
                                  <>
                                    Permanently delete <span className="font-mono font-medium text-foreground">{sec.name}</span>?
                                    Every project that inherits it loses the value immediately. This cannot be undone.
                                  </>
                                ),
                                confirmLabel: "Delete secret",
                                pendingLabel: "Deleting…",
                                run: () => deleteSecret.mutateAsync(sec.name),
                              });
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-red-600" />
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {isAdmin && (
          <form onSubmit={handleSave} className="grid items-end gap-2 sm:grid-cols-[14rem_1fr_auto]">
            <div className="flex flex-col gap-1">
              <Label htmlFor="org-secret-name" className="text-xs font-medium">
                Secret name
              </Label>
              <Input
                id="org-secret-name"
                data-testid="org-secret-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="ANTHROPIC_API_KEY"
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="org-secret-value" className="text-xs font-medium">
                Secret value
              </Label>
              <Input
                ref={valueInputRef}
                id="org-secret-value"
                data-testid="org-secret-value-input"
                type="password"
                autoComplete="off"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="Paste secret value"
                className="font-mono text-xs"
              />
            </div>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              data-testid="org-secret-save-btn"
              disabled={!name.trim() || !value || upsertSecret.isPending}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {upsertSecret.isPending ? "Saving…" : "Save Secret"}
            </Button>
          </form>
        )}

        {error && (
          <p role="alert" className="text-xs text-red-600">
            {error}
          </p>
        )}
      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} testId="org-secret-confirm" />
    </Section>
  );
}

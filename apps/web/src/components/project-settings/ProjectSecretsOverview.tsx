import { Link } from "@tanstack/react-router";
import { AlertTriangle, KeyRound, Pencil } from "lucide-react";
import { extractSecretRefs, type ProjectSettings } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { formatDateTime } from "~/lib/task-detail";

/** Read-only "Project Secrets" section: saved project secrets, inherited org secrets, and missing config refs. */
export function ProjectSecretsOverview({
  settings,
  onEditSecrets,
}: {
  settings: ProjectSettings;
  onEditSecrets: () => void;
}) {
  const { project, secrets, orgSecrets } = settings;
  const projectSecretNames = new Set(secrets.map((s) => s.name));
  const orgSecretNames = new Set(orgSecrets.map((s) => s.name));
  const savedSecretNames = new Set([...projectSecretNames, ...orgSecretNames]);
  const missingSecrets = extractSecretRefs(project.config).filter((name) => !savedSecretNames.has(name));

  return (
    <Section
      id="secrets"
      title="Project Secrets"
      className="scroll-mt-28 lg:col-span-2"
      aside={
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <KeyRound className="h-3.5 w-3.5" aria-hidden /> Encrypted at rest · write-only
        </span>
      }
    >
      <div className="flex flex-col gap-4">
        {missingSecrets.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
              <span>
                Missing secrets referenced in config:{" "}
                <span className="font-mono font-medium">{missingSecrets.join(", ")}</span>.
              </span>
            </div>
            <Button type="button" variant="outline" size="sm" className="h-7 bg-white text-xs" onClick={onEditSecrets}>
              <Pencil className="h-3 w-3" aria-hidden /> Edit &amp; add secrets
            </Button>
          </div>
        )}
        {secrets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No project-level secrets configured yet. Click <span className="font-medium text-foreground">Edit Project</span> to store a project-specific token or override an organization secret.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="pb-2 pr-4 font-semibold">Name</th>
                  <th className="pb-2 pr-4 font-semibold">Scope</th>
                  <th className="pb-2 pr-4 font-semibold">Hint</th>
                  <th className="pb-2 font-semibold">Last updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {secrets.map((secret) => (
                  <tr key={secret.name}>
                    <td className="py-2 pr-4 font-mono text-xs font-medium">{secret.name}</td>
                    <td className="py-2 pr-4">
                      {orgSecretNames.has(secret.name) ? (
                        <Badge variant="warning" className="text-[10px]">
                          Overrides org
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px]">
                          Project
                        </Badge>
                      )}
                    </td>
                    <td className="py-2 pr-4 font-mono text-xs text-muted-foreground">{secret.hint}</td>
                    <td className="py-2 text-xs text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {orgSecrets.length > 0 && (
          <div className="border-t border-border pt-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">Inherited Organization Secrets</h3>
              <Link to="/settings/org" className="text-xs text-blue-700 hover:underline">
                Manage in Organization Settings
              </Link>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <th className="pb-2 pr-4 font-semibold">Name</th>
                    <th className="pb-2 pr-4 font-semibold">Status</th>
                    <th className="pb-2 pr-4 font-semibold">Hint</th>
                    <th className="pb-2 font-semibold">Last updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {orgSecrets.map((secret) => (
                    <tr key={secret.name}>
                      <td className="py-2 pr-4 font-mono text-xs font-medium">{secret.name}</td>
                      <td className="py-2 pr-4">
                        {projectSecretNames.has(secret.name) ? (
                          <Badge variant="secondary" className="text-[10px]">
                            Overridden by project
                          </Badge>
                        ) : (
                          <Badge variant="info" className="text-[10px]">
                            Inherited from org
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-muted-foreground">{secret.hint}</td>
                      <td className="py-2 text-xs text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Section>
  );
}

import { Ban } from "lucide-react";
import { MCP_ROLE_METADATA, type ProjectSummary } from "@sdlc-ai/shared";
import type { ConfirmRequest } from "~/components/ConfirmDialog";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useMcpOAuthGrants, useRevokeOAuthGrant } from "~/lib/mcp-query";
import { formatDateTime } from "~/lib/task-detail";
import { LoadErrorRow } from "./LoadErrorRow";
import { ProjectScopeCell } from "./ProjectScopeCell";
import { getGrantStatus } from "./status";

export function OAuthGrantsSection({
  orgId,
  projectById,
  onConfirm,
  onActionError,
}: {
  orgId: string | undefined;
  projectById: ReadonlyMap<string, ProjectSummary>;
  onConfirm: (request: ConfirmRequest) => void;
  onActionError: (message: string | null) => void;
}) {
  const grantsQuery = useMcpOAuthGrants(orgId);
  const revokeGrantMutation = useRevokeOAuthGrant({
    onSuccess: () => onActionError(null),
    onError: onActionError,
  });
  const grants = grantsQuery.data?.grants ?? [];

  return (
    <Section title={`Connected OAuth Clients (${grants.length})`} flush>
      {grantsQuery.isLoading ? (
        <p className="p-4 text-xs text-muted-foreground">Loading connected OAuth clients...</p>
      ) : grantsQuery.error ? (
        <LoadErrorRow
          label="Failed to load OAuth clients"
          error={grantsQuery.error}
          onRetry={() => void grantsQuery.refetch()}
          retrying={grantsQuery.isFetching}
        />
      ) : grants.length === 0 ? (
        <p className="p-4 text-xs text-muted-foreground">
          No OAuth clients authorized yet. Add the MCP URL above in Claude Code, Cursor, or OpenCode and sign in when
          prompted.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-secondary/30 text-[11px] font-medium text-muted-foreground">
                <th className="px-4 py-2.5">Client</th>
                <th className="px-4 py-2.5">Role</th>
                <th className="px-4 py-2.5">Scope</th>
                <th className="px-4 py-2.5">Refresh Expires</th>
                <th className="px-4 py-2.5">Last Used</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {grants.map((g) => {
                const status = getGrantStatus(g);
                const isActive = status.label === "Active";
                return (
                  <tr key={g.id} className="hover:bg-secondary/20">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-foreground">{g.clientName}</div>
                      <div className="font-mono text-[10px] text-muted-foreground">{g.clientId}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge variant={MCP_ROLE_METADATA[g.role].badgeVariant}>{g.role}</Badge>
                    </td>
                    <td className="px-4 py-2.5">
                      <ProjectScopeCell projectIds={g.projectIds} projectById={projectById} />
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">{formatDateTime(g.refreshTokenExpiresAt)}</td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {g.lastUsedAt ? formatDateTime(g.lastUsedAt) : "Never"}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {isActive && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={revokeGrantMutation.isPending}
                          onClick={() =>
                            onConfirm({
                              title: "Revoke OAuth grant",
                              description: (
                                <>
                                  Revoke access for <span className="font-medium text-foreground">{g.clientName}</span>?
                                  The client is signed out immediately and has to be authorized again. This cannot be
                                  undone.
                                </>
                              ),
                              confirmLabel: "Revoke grant",
                              pendingLabel: "Revoking…",
                              run: () => revokeGrantMutation.mutateAsync(g.id),
                            })
                          }
                        >
                          <Ban className="h-3.5 w-3.5" aria-hidden /> Revoke
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

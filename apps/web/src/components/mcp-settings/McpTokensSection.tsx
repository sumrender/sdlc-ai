import { Ban, KeyRound, Plus, Trash2 } from "lucide-react";
import { MCP_ROLE_METADATA, type ProjectSummary } from "@sdlc-ai/shared";
import type { ConfirmRequest } from "~/components/ConfirmDialog";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useDeleteMcpToken, useMcpTokens, useRevokeMcpToken } from "~/lib/mcp-query";
import { formatDateTime } from "~/lib/task-detail";
import { LoadErrorRow } from "./LoadErrorRow";
import { ProjectScopeCell } from "./ProjectScopeCell";
import { getTokenStatus } from "./status";

export function McpTokensSection({
  orgId,
  projectById,
  onCreate,
  onConfirm,
  onActionError,
}: {
  orgId: string | undefined;
  projectById: ReadonlyMap<string, ProjectSummary>;
  onCreate: () => void;
  onConfirm: (request: ConfirmRequest) => void;
  onActionError: (message: string | null) => void;
}) {
  const tokensQuery = useMcpTokens(orgId);
  const callbacks = { onSuccess: () => onActionError(null), onError: onActionError };
  const revokeMutation = useRevokeMcpToken(callbacks);
  const deleteMutation = useDeleteMcpToken(callbacks);
  const tokens = tokensQuery.data?.tokens ?? [];

  return (
    <Section
      title={`Static API Tokens (${tokens.length})`}
      aside={
        tokens.length > 0 ? (
          <Button size="sm" variant="outline" onClick={onCreate}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> Create Token
          </Button>
        ) : null
      }
      flush
    >
      {tokensQuery.isLoading ? (
        <p className="p-4 text-xs text-muted-foreground">Loading tokens...</p>
      ) : tokensQuery.error ? (
        <LoadErrorRow
          label="Failed to load MCP tokens"
          error={tokensQuery.error}
          onRetry={() => void tokensQuery.refetch()}
          retrying={tokensQuery.isFetching}
        />
      ) : tokens.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
          <KeyRound className="h-6 w-6 text-muted-foreground" aria-hidden />
          <p className="text-[13px] font-medium text-foreground">No MCP tokens yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            Create a Bearer token to connect Claude Code, Cursor, or OpenCode to this SDLC-AI control plane.
          </p>
          <Button size="sm" className="mt-1" onClick={onCreate}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> New MCP Token
          </Button>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-secondary/30 text-[11px] font-medium text-muted-foreground">
                <th className="px-4 py-2.5">Name</th>
                <th className="px-4 py-2.5">Prefix</th>
                <th className="px-4 py-2.5">Role</th>
                <th className="px-4 py-2.5">Scope</th>
                <th className="px-4 py-2.5">Expires</th>
                <th className="px-4 py-2.5">Last Used</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {tokens.map((t) => {
                const status = getTokenStatus(t);
                const isActive = status.label === "Active";
                return (
                  <tr key={t.id} className="hover:bg-secondary/20">
                    <td className="px-4 py-2.5 font-medium text-foreground">{t.name}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-muted-foreground">{t.tokenPrefix}…</td>
                    <td className="px-4 py-2.5">
                      <Badge variant={MCP_ROLE_METADATA[t.role].badgeVariant}>{t.role}</Badge>
                    </td>
                    <td className="px-4 py-2.5">
                      <ProjectScopeCell projectIds={t.projectIds} projectById={projectById} />
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {t.expiresAt ? formatDateTime(t.expiresAt) : "Never"}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {t.lastUsedAt ? formatDateTime(t.lastUsedAt) : "Never"}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-end gap-1.5">
                        {isActive && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={revokeMutation.isPending}
                            onClick={() =>
                              onConfirm({
                                title: "Revoke MCP token",
                                description: (
                                  <>
                                    Revoke <span className="font-medium text-foreground">{t.name}</span> (
                                    <span className="font-mono">{t.tokenPrefix}…</span>)? Every client using it stops
                                    working immediately. A revoked token cannot be re-activated.
                                  </>
                                ),
                                confirmLabel: "Revoke token",
                                pendingLabel: "Revoking…",
                                run: () => revokeMutation.mutateAsync(t.id),
                              })
                            }
                          >
                            <Ban className="h-3.5 w-3.5" aria-hidden /> Revoke
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Delete token ${t.name}`}
                          disabled={deleteMutation.isPending}
                          onClick={() =>
                            onConfirm({
                              title: "Delete MCP token",
                              description: (
                                <>
                                  Permanently delete <span className="font-medium text-foreground">{t.name}</span> (
                                  <span className="font-mono">{t.tokenPrefix}…</span>)?
                                  {isActive ? " Every client using it stops working immediately." : ""} This cannot be
                                  undone.
                                </>
                              ),
                              confirmLabel: "Delete token",
                              pendingLabel: "Deleting…",
                              run: () => deleteMutation.mutateAsync(t.id),
                            })
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-red-600" />
                        </Button>
                      </div>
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

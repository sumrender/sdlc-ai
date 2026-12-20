import { useState, type FormEvent } from "react";
import { Link2, Trash2, Users, X } from "lucide-react";
import { ORG_MEMBER_ROLES, type OrgInvitationDto, type OrgMemberRole } from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { CopyButton } from "~/components/CopyButton";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  useCreateOrgInvitation,
  useDeleteOrgInvitation,
  useLeaveOrg,
  useOrgInvitations,
  useOrgMembers,
  useRemoveOrgMember,
  useUpdateOrgMemberRole,
} from "~/lib/org-query";
import { formatDateTime } from "~/lib/task-detail";

export function MembersAndInvitationsSection({
  orgId,
  currentUserId,
  isAdmin,
  isOwner,
}: {
  orgId: string;
  currentUserId: string;
  isAdmin: boolean;
  isOwner: boolean;
}) {
  const membersQuery = useOrgMembers(orgId);
  const updateRole = useUpdateOrgMemberRole(orgId);
  const removeMember = useRemoveOrgMember(orgId);
  const leaveOrg = useLeaveOrg(orgId);

  const invitationsQuery = useOrgInvitations(orgId, isAdmin);
  const createInvitation = useCreateOrgInvitation(orgId);
  const deleteInvitation = useDeleteOrgInvitation(orgId);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<OrgMemberRole>("member");
  const [latestInvite, setLatestInvite] = useState<OrgInvitationDto | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const members = membersQuery.data ?? [];
  const invitations = invitationsQuery.data ?? [];
  const assignableInviteRoles: readonly OrgMemberRole[] = isOwner ? ORG_MEMBER_ROLES : ["admin", "member"];
  const showActionsColumn = isAdmin || members.some((m) => m.userId === currentUserId);

  const handleCreateInvite = (e: FormEvent) => {
    e.preventDefault();
    setInviteError(null);
    const trimmedEmail = inviteEmail.trim();
    createInvitation.mutate(
      {
        email: trimmedEmail ? trimmedEmail : null,
        role: inviteRole,
        expiresInDays: 7,
      },
      {
        onSuccess: (created) => {
          setLatestInvite(created);
          setInviteEmail("");
        },
        onError: (err) => setInviteError(err.message),
      },
    );
  };

  return (
    <Section
      title="Members & Invitations"
      aside={
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Users className="h-3.5 w-3.5" aria-hidden />
          {members.length} member(s)
        </span>
      }
    >
      <div className="flex flex-col gap-5">
        {membersQuery.isPending ? (
          <p className="text-xs text-muted-foreground">Loading members…</p>
        ) : membersQuery.isError ? (
          <p role="alert" className="text-xs text-red-600">
            Could not load members: {membersQuery.error.message}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/40 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 font-semibold">User</th>
                  <th className="px-3 py-2 font-semibold">Email</th>
                  <th className="px-3 py-2 font-semibold">Role</th>
                  <th className="px-3 py-2 font-semibold">Joined</th>
                  {showActionsColumn && <th className="px-3 py-2 text-right font-semibold">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {members.map((m) => {
                  const isSelf = m.userId === currentUserId;
                  const canRemove = isSelf || (isAdmin && (m.role !== "owner" || isOwner));
                  return (
                    <tr key={m.id}>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-foreground">{m.user.name}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">@{m.user.githubLogin}</span>
                          {isSelf && (
                            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                              You
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{m.user.email ?? "—"}</td>
                      <td className="px-3 py-2">
                        {isOwner ? (
                          <select
                            aria-label={`Role for ${m.user.githubLogin}`}
                            value={m.role}
                            disabled={updateRole.isPending}
                            onChange={(e) => {
                              // The select stays on the saved role until the change is confirmed and applied.
                              const nextRole = ORG_MEMBER_ROLES.find((r) => r === e.target.value);
                              if (!nextRole || nextRole === m.role) return;
                              setConfirm({
                                title: isSelf ? "Change your own role" : "Change member role",
                                description: (
                                  <>
                                    Change{" "}
                                    <span className="font-mono font-medium text-foreground">@{m.user.githubLogin}</span>{" "}
                                    from <span className="font-medium text-foreground">{m.role}</span> to{" "}
                                    <span className="font-medium text-foreground">{nextRole}</span>?
                                    {isSelf && nextRole !== "owner"
                                      ? " You will lose owner access and cannot undo this yourself."
                                      : " Their access changes immediately."}
                                  </>
                                ),
                                confirmLabel: "Change role",
                                pendingLabel: "Saving…",
                                destructive: isSelf && nextRole !== "owner",
                                run: () => updateRole.mutateAsync({ userId: m.userId, input: { role: nextRole } }),
                              });
                            }}
                            className="h-7 rounded border border-input bg-background px-2 text-xs"
                          >
                            {ORG_MEMBER_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <Badge variant="secondary" className="text-[10px]">
                            {m.role}
                          </Badge>
                        )}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{formatDateTime(m.createdAt)}</td>
                      {showActionsColumn && (
                        <td className="px-3 py-2 text-right">
                          {canRemove && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={removeMember.isPending || leaveOrg.isPending}
                              onClick={() => {
                                setConfirm(
                                  isSelf
                                    ? {
                                        title: "Leave organization",
                                        description:
                                          "You will immediately lose access to this organization's projects, tasks, secrets and MCP tokens. To come back, an admin has to invite you again.",
                                        confirmLabel: "Leave organization",
                                        pendingLabel: "Leaving…",
                                        run: () => leaveOrg.mutateAsync(m.userId),
                                      }
                                    : {
                                        title: "Remove member",
                                        description: (
                                          <>
                                            Remove{" "}
                                            <span className="font-mono font-medium text-foreground">
                                              @{m.user.githubLogin}
                                            </span>{" "}
                                            from this organization? They lose access immediately.
                                          </>
                                        ),
                                        confirmLabel: "Remove member",
                                        pendingLabel: "Removing…",
                                        run: () => removeMember.mutateAsync(m.userId),
                                      },
                                );
                              }}
                              aria-label={isSelf ? "Leave organization" : `Remove ${m.user.githubLogin}`}
                              data-testid={isSelf ? "org-leave-btn" : undefined}
                            >
                              {isSelf ? (
                                <span className="text-red-600">Leave</span>
                              ) : (
                                <Trash2 className="h-3.5 w-3.5 text-red-600" />
                              )}
                            </Button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {isAdmin && (
          <div className="flex flex-col gap-3 border-t border-border pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-foreground">Shareable Invitations</h3>
              <span className="text-[11px] text-muted-foreground">Expires in 7 days</span>
            </div>

            <form onSubmit={handleCreateInvite} className="grid items-end gap-2 sm:grid-cols-[1fr_9rem_auto]">
              <div className="flex flex-col gap-1">
                <Label htmlFor="invite-email" className="text-xs font-medium">
                  Restrict to email (optional)
                </Label>
                <Input
                  id="invite-email"
                  data-testid="org-invite-email-input"
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="Leave blank for any signed-in GitHub user"
                  className="text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="invite-role" className="text-xs font-medium">
                  Role
                </Label>
                <select
                  id="invite-role"
                  data-testid="org-invite-role-select"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as OrgMemberRole)}
                  className="h-9 rounded-md border border-input bg-background px-3 text-xs"
                >
                  {assignableInviteRoles.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <Button type="submit" size="sm" variant="outline" data-testid="org-invite-create-btn" disabled={createInvitation.isPending}>
                <Link2 className="h-3.5 w-3.5" aria-hidden />
                {createInvitation.isPending ? "Creating…" : "Create Invite Link"}
              </Button>
            </form>

            {inviteError && (
              <p role="alert" className="text-xs text-red-600">
                {inviteError}
              </p>
            )}

            {latestInvite?.inviteUrl && (
              <div
                role="status"
                data-testid="org-invite-created-banner"
                className="flex flex-wrap items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-950"
              >
                <span className="font-medium">Shareable invite link (shown once):</span>
                <code
                  id="org-invite-created-url"
                  className="min-w-0 flex-1 select-all break-all rounded border border-emerald-300 bg-white px-2.5 py-1 font-mono text-[11px] text-foreground"
                >
                  {latestInvite.inviteUrl}
                </code>
                <CopyButton value={latestInvite.inviteUrl} label="Copy Invite URL" fallbackTargetId="org-invite-created-url" />
                <button
                  type="button"
                  onClick={() => setLatestInvite(null)}
                  aria-label="Dismiss invite link banner"
                  className="rounded p-1 text-emerald-800 hover:bg-emerald-200/60"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </div>
            )}

            {invitationsQuery.isPending ? (
              <p className="text-xs text-muted-foreground">Loading invitations…</p>
            ) : invitationsQuery.isError ? (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-red-600">
                <span>Could not load invitations: {invitationsQuery.error.message}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void invitationsQuery.refetch()}
                  disabled={invitationsQuery.isFetching}
                >
                  Retry
                </Button>
              </div>
            ) : invitations.length > 0 ? (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-secondary/40 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                      <th className="px-3 py-2 font-semibold">Recipient</th>
                      <th className="px-3 py-2 font-semibold">Role</th>
                      <th className="px-3 py-2 font-semibold">Status</th>
                      <th className="px-3 py-2 font-semibold">Expires</th>
                      <th className="px-3 py-2 text-right font-semibold">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {invitations.map((inv) => {
                      const expired = !inv.acceptedAt && Date.parse(inv.expiresAt) <= Date.now();
                      const isPending = !inv.acceptedAt && !expired;
                      return (
                        <tr key={inv.id}>
                          <td className="px-3 py-2 font-mono text-[11px]">{inv.email ?? "Anyone with link"}</td>
                          <td className="px-3 py-2">
                            <Badge variant="outline" className="text-[10px]">
                              {inv.role}
                            </Badge>
                          </td>
                          <td className="px-3 py-2">
                            {inv.acceptedAt ? (
                              <Badge variant="success" className="text-[10px]">
                                Accepted
                              </Badge>
                            ) : expired ? (
                              <Badge variant="secondary" className="text-[10px]">
                                Expired
                              </Badge>
                            ) : (
                              <Badge variant="info" className="text-[10px]">
                                Pending
                              </Badge>
                            )}
                          </td>
                          <td className="px-3 py-2 text-muted-foreground">{formatDateTime(inv.expiresAt)}</td>
                          <td className="px-3 py-2 text-right">
                            {isPending && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label={`Revoke invitation for ${inv.email ?? inv.id}`}
                                disabled={deleteInvitation.isPending}
                                onClick={() =>
                                  setConfirm({
                                    title: "Revoke invitation",
                                    description: (
                                      <>
                                        Revoke the invitation for{" "}
                                        <span className="font-medium text-foreground">{inv.email ?? "anyone with the link"}</span>?
                                        The link stops working immediately.
                                      </>
                                    ),
                                    confirmLabel: "Revoke invitation",
                                    pendingLabel: "Revoking…",
                                    run: async () => {
                                      await deleteInvitation.mutateAsync(inv.id);
                                      setLatestInvite((prev) => (prev?.id === inv.id ? null : prev));
                                    },
                                  })
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5 text-red-600" />
                              </Button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No active invitations.</p>
            )}
          </div>
        )}
      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} testId="org-member-confirm" />
    </Section>
  );
}

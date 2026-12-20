import { useEffect, useRef, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  Building2,
  CheckCircle2,
  ExternalLink,
  Github,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  MAX_CONCURRENT_TASKS_LIMIT,
  MaxConcurrentTasksSchema,
  ORG_MEMBER_ROLES,
  SecretNameSchema,
  type GitHubInstallationDto,
  type OrgInvitationDto,
  type OrgMemberRole,
} from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { CopyButton } from "~/components/CopyButton";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useApi } from "~/lib/api-context";
import { useAuthMe } from "~/lib/auth-query";
import {
  useCreateOrgInvitation,
  useDeleteGitHubInstallation,
  useDeleteOrg,
  useDeleteOrgInvitation,
  useDeleteOrgSecret,
  useGitHubInstallationRepos,
  useGitHubInstallations,
  useOrgDetail,
  useOrgInvitations,
  useOrgMembers,
  useOrgSecrets,
  useLeaveOrg,
  useRemoveOrgMember,
  useUpdateOrg,
  useUpdateOrgMemberRole,
  useUpsertOrgSecret,
} from "~/lib/org-query";
import { formatDateTime } from "~/lib/task-detail";

export const Route = createFileRoute("/settings/org")({
  validateSearch: (search: Record<string, unknown>): { github_app?: string } => ({
    github_app: typeof search.github_app === "string" ? search.github_app : undefined,
  }),
  component: OrganizationSettingsPage,
});

function OrganizationSettingsPage() {
  const { github_app: githubAppParam } = Route.useSearch();
  const authMe = useAuthMe();
  const orgId = authMe.data?.activeOrg.id ?? "";
  const orgDetail = useOrgDetail(orgId || undefined);

  if (authMe.isPending || !authMe.data) {
    return <p className="p-6 text-sm text-muted-foreground">Loading organization…</p>;
  }

  const activeOrg = authMe.data.activeOrg;

  const role = activeOrg.role;
  const isAdmin = role === "owner" || role === "admin";
  const isOwner = role === "owner";

  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4 p-4 lg:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Building2 className="h-3.5 w-3.5" aria-hidden />
            <span>Control Plane</span>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">Organization</span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-medium tracking-[-0.025em]">{orgDetail.data?.name ?? activeOrg.name}</h1>
            <Badge variant="outline" className="font-mono text-[11px]">
              {activeOrg.slug}
            </Badge>
            <Badge variant="secondary" className="text-[11px]">
              {role}
            </Badge>
            {activeOrg.isPersonal && (
              <Badge variant="info" className="text-[11px]">
                Personal
              </Badge>
            )}
          </div>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            Manage organization settings, team members, shareable invitations, encrypted secret vaults, and GitHub App installations.
          </p>
        </div>
      </header>

      {githubAppParam === "connected" && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
          <span>GitHub App installation connected to {activeOrg.name}.</span>
        </div>
      )}

      {orgDetail.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700"
        >
          <span>Could not load organization details: {orgDetail.error.message}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void orgDetail.refetch()}
            disabled={orgDetail.isFetching}
          >
            Retry
          </Button>
        </div>
      )}

      <GeneralSection
        key={`general-${activeOrg.id}`}
        orgId={orgId}
        initialName={orgDetail.data?.name ?? activeOrg.name}
        initialSlug={activeOrg.slug}
        initialMaxConcurrentTasks={orgDetail.data?.maxConcurrentTasks ?? activeOrg.maxConcurrentTasks}
        dekVersion={orgDetail.data?.dekVersion}
        hasEfsAccessPoint={orgDetail.data?.hasEfsAccessPoint}
        isAdmin={isAdmin}
      />

      <OrgSecretsSection key={`secrets-${activeOrg.id}`} orgId={orgId} isAdmin={isAdmin} />

      <MembersAndInvitationsSection
        key={`members-${activeOrg.id}`}
        orgId={orgId}
        currentUserId={authMe.data.user.id}
        isAdmin={isAdmin}
        isOwner={isOwner}
      />

      <GitHubAppSection
        key={`github-${activeOrg.id}`}
        orgId={orgId}
        isAdmin={isAdmin}
        githubAppEnabled={authMe.data.githubAppEnabled}
      />

      {isOwner && <DangerZoneSection key={`danger-${activeOrg.id}`} orgId={orgId} orgSlug={activeOrg.slug} />}
    </div>
  );
}

function GeneralSection({
  orgId,
  initialName,
  initialSlug,
  initialMaxConcurrentTasks,
  dekVersion,
  hasEfsAccessPoint,
  isAdmin,
}: {
  orgId: string;
  initialName: string;
  initialSlug: string;
  initialMaxConcurrentTasks: number;
  dekVersion?: number;
  hasEfsAccessPoint?: boolean;
  isAdmin: boolean;
}) {
  const [name, setName] = useState(initialName);
  const [maxConcurrent, setMaxConcurrent] = useState(String(initialMaxConcurrentTasks));
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setName(initialName);
  }, [initialName]);

  useEffect(() => {
    setMaxConcurrent(String(initialMaxConcurrentTasks));
  }, [initialMaxConcurrentTasks]);

  useEffect(
    () => () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const updateOrg = useUpdateOrg(orgId);

  // `parseInt` would accept "3.7" (as 3) and "1e1" (as 1); only plain digits are a whole number.
  const parsedMax = /^\d+$/.test(maxConcurrent.trim()) ? Number(maxConcurrent.trim()) : Number.NaN;
  const maxValid = MaxConcurrentTasksSchema.safeParse(parsedMax).success;
  const isDirty = name.trim() !== initialName.trim() || parsedMax !== initialMaxConcurrentTasks;
  const canSave = isAdmin && isDirty && Boolean(name.trim()) && maxValid && !updateOrg.isPending;

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    setSavedNotice(false);
    updateOrg.mutate(
      { name: name.trim(), maxConcurrentTasks: parsedMax },
      {
        onSuccess: () => {
          setSavedNotice(true);
          savedTimerRef.current = setTimeout(() => setSavedNotice(false), 2500);
        },
      },
    );
  };

  return (
    <Section
      title="General"
      aside={
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {dekVersion !== undefined && (
            <Badge
              variant="outline"
              className="font-mono text-[10px]"
              title="Data Encryption Key version used to envelope-encrypt organization secrets"
            >
              DEK v{dekVersion}
            </Badge>
          )}
          {hasEfsAccessPoint && (
            <Badge
              variant="success"
              className="text-[10px]"
              title="Organization workspaces use a dedicated isolated Amazon EFS access point"
            >
              EFS isolated
            </Badge>
          )}
        </div>
      }
    >
      <form onSubmit={handleSave} className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-name" className="text-xs font-medium">
              Organization Name
            </Label>
            <Input
              id="org-name"
              data-testid="org-settings-name-input"
              value={name}
              disabled={!isAdmin}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-slug" className="text-xs font-medium">
              Slug
            </Label>
            <Input id="org-slug" value={initialSlug} disabled className="font-mono text-xs" />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-max-concurrent" className="text-xs font-medium">
              Org Concurrency Cap (1–{MAX_CONCURRENT_TASKS_LIMIT})
            </Label>
            <Input
              id="org-max-concurrent"
              data-testid="org-settings-concurrency-input"
              type="number"
              min={1}
              max={MAX_CONCURRENT_TASKS_LIMIT}
              value={maxConcurrent}
              disabled={!isAdmin}
              onChange={(e) => setMaxConcurrent(e.target.value)}
            />
          </div>
        </div>

        {!maxValid && (
          <p role="alert" className="text-xs text-red-600">
            Concurrency cap must be a whole number between 1 and {MAX_CONCURRENT_TASKS_LIMIT}.
          </p>
        )}

        {updateOrg.isError && (
          <p role="alert" className="text-xs text-red-600">
            {updateOrg.error.message}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {isAdmin ? (
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" data-testid="org-settings-save-btn" disabled={!canSave}>
                {updateOrg.isPending ? "Saving…" : "Save Changes"}
              </Button>
              {savedNotice && <span className="text-xs text-emerald-700">Saved.</span>}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Only organization admins or owners can modify organization settings.
            </p>
          )}
        </div>
      </form>
    </Section>
  );
}

function DangerZoneSection({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  const deleteOrg = useDeleteOrg(orgId);

  const handleOpenChange = (open: boolean) => {
    if (!open && deleteOrg.isPending) return;
    setDeleteOpen(open);
    deleteOrg.reset();
    if (!open) {
      setConfirmSlug("");
    }
  };

  return (
    <Section title="Danger Zone">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">Delete this organization</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Permanently remove <span className="font-mono text-foreground">{orgSlug}</span> and all its projects,
            tasks, secrets, GitHub App installations, and MCP tokens. This cannot be undone.
          </p>
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          data-testid="delete-org-open-btn"
          onClick={() => {
            deleteOrg.reset();
            setConfirmSlug("");
            setDeleteOpen(true);
          }}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden />
          Delete Organization
        </Button>
      </div>

      <Dialog open={deleteOpen} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete organization permanently</DialogTitle>
            <DialogDescription>
              This permanently deletes <span className="font-mono font-semibold text-foreground">{orgSlug}</span> and
              all its projects, tasks, secrets, installations, and MCP tokens. Type the organization slug to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="delete-org-confirm-slug">Organization slug</Label>
            <Input
              id="delete-org-confirm-slug"
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder={orgSlug}
              className="font-mono text-xs"
            />
            {deleteOrg.isError && (
              <p role="alert" className="text-xs text-red-600">
                {deleteOrg.error.message}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={deleteOrg.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={confirmSlug !== orgSlug || deleteOrg.isPending}
              onClick={() => deleteOrg.mutate()}
            >
              {deleteOrg.isPending ? "Deleting…" : "Delete organization permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function OrgSecretsSection({ orgId, isAdmin }: { orgId: string; isAdmin: boolean }) {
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

function MembersAndInvitationsSection({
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

function GitHubAppSection({
  orgId,
  isAdmin,
  githubAppEnabled,
}: {
  orgId: string;
  isAdmin: boolean;
  githubAppEnabled: boolean;
}) {
  const { client } = useApi();
  const installationsQuery = useGitHubInstallations(orgId);
  const deleteInstallation = useDeleteGitHubInstallation(orgId);

  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [previewInstId, setPreviewInstId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const installations = installationsQuery.data ?? [];

  const handleInstallClick = async () => {
    setConnecting(true);
    setConnectError(null);
    try {
      const res = await client.getGitHubAppInstallUrl(orgId, "/settings/org?github_app=connected");
      window.location.assign(res.url);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
      setConnecting(false);
    }
  };

  return (
    <Section
      title="GitHub App Integration"
      aside={
        isAdmin && githubAppEnabled ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="install-github-app-btn"
            disabled={connecting}
            onClick={() => void handleInstallClick()}
          >
            <Github className="h-3.5 w-3.5" aria-hidden />
            {connecting ? "Redirecting…" : "Install GitHub App"}
          </Button>
        ) : null
      }
    >
      <div className="flex flex-col gap-3">
        {!githubAppEnabled && (
          <p className="text-xs text-muted-foreground">
            GitHub App integration is not configured on this server (<code className="font-mono">GITHUB_APP_ID</code> /{" "}
            <code className="font-mono">GITHUB_APP_SLUG</code> unset). Configure GitHub App credentials on the server to
            connect repositories.
          </p>
        )}

        {connectError && (
          <p role="alert" className="text-xs text-red-600">
            {connectError}
          </p>
        )}

        {installationsQuery.isPending ? (
          <p className="text-xs text-muted-foreground">Loading GitHub App installations…</p>
        ) : installationsQuery.isError ? (
          <p role="alert" className="text-xs text-red-600">
            Could not load GitHub installations: {installationsQuery.error.message}
          </p>
        ) : installations.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No GitHub App installations connected to this organization yet.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {installations.map((inst) => (
              <InstallationCard
                key={inst.id}
                orgId={orgId}
                installation={inst}
                isAdmin={isAdmin}
                previewOpen={previewInstId === inst.id}
                onTogglePreview={() => setPreviewInstId((prev) => (prev === inst.id ? null : inst.id))}
                disconnecting={deleteInstallation.isPending}
                onDisconnect={() =>
                  setConfirm({
                    title: "Disconnect GitHub App installation",
                    description: (
                      <>
                        Disconnect <span className="font-medium text-foreground">{inst.accountLogin}</span> from this
                        organization? Projects that use its repositories can no longer clone, push or open pull requests
                        until it is connected again.
                      </>
                    ),
                    confirmLabel: "Disconnect",
                    pendingLabel: "Disconnecting…",
                    run: async () => {
                      await deleteInstallation.mutateAsync(inst.id);
                      setPreviewInstId((prev) => (prev === inst.id ? null : prev));
                    },
                  })
                }
              />
            ))}
          </div>
        )}

      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} testId="github-installation-confirm" />
    </Section>
  );
}

function InstallationCard({
  orgId,
  installation,
  isAdmin,
  previewOpen,
  onTogglePreview,
  disconnecting,
  onDisconnect,
}: {
  orgId: string;
  installation: GitHubInstallationDto;
  isAdmin: boolean;
  previewOpen: boolean;
  onTogglePreview: () => void;
  disconnecting: boolean;
  onDisconnect: () => void;
}) {
  const reposQuery = useGitHubInstallationRepos(
    orgId,
    installation.id,
    previewOpen && !installation.suspendedAt,
  );

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          {installation.accountAvatarUrl ? (
            <img
              src={installation.accountAvatarUrl}
              alt=""
              className="h-6 w-6 rounded-full border border-border"
            />
          ) : (
            <Github className="h-5 w-5 text-muted-foreground" aria-hidden />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-foreground">{installation.accountLogin}</span>
              <Badge variant="outline" className="text-[10px]">
                {installation.accountType}
              </Badge>
              <Badge variant="secondary" className="text-[10px]">
                {installation.repositorySelection === "all" ? "All repositories" : "Selected repositories"}
              </Badge>
              {installation.suspendedAt && (
                <Badge variant="destructive" className="text-[10px]">
                  Suspended
                </Badge>
              )}
            </div>
            <p className="font-mono text-[10px] text-muted-foreground">
              Installation #{installation.installationId} · Connected {formatDateTime(installation.createdAt)}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(installation.suspendedAt)}
            onClick={onTogglePreview}
          >
            {previewOpen ? "Hide Repos" : "Preview Repos"}
          </Button>
          {isAdmin && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disconnecting}
              onClick={onDisconnect}
              aria-label={`Disconnect installation ${installation.accountLogin}`}
            >
              <Trash2 className="h-3.5 w-3.5 text-red-600" />
            </Button>
          )}
        </div>
      </div>

      {previewOpen && (
        <div className="rounded-md border border-border bg-secondary/30 p-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px] font-medium text-muted-foreground">Accessible Repositories</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => void reposQuery.refetch()}
              disabled={reposQuery.isFetching}
            >
              <RefreshCw className={`h-3 w-3 ${reposQuery.isFetching ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
          </div>
          {reposQuery.isPending ? (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              <span>Loading repositories…</span>
            </div>
          ) : reposQuery.isError ? (
            <p role="alert" className="text-red-600">
              {reposQuery.error.message}
            </p>
          ) : (reposQuery.data?.repos ?? []).length === 0 ? (
            <p className="text-muted-foreground">No accessible repositories returned.</p>
          ) : (
            <ul className="grid gap-1 sm:grid-cols-2">
              {reposQuery.data.repos.map((repo) => (
                <li
                  key={repo.id}
                  className="flex items-center justify-between gap-2 rounded border border-border bg-card px-2 py-1"
                >
                  <a
                    href={`https://github.com/${repo.fullName}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[11px] text-blue-700 hover:underline"
                  >
                    <span className="truncate">{repo.fullName}</span>
                    <ExternalLink className="h-2.5 w-2.5 shrink-0" aria-hidden />
                  </a>
                  <span className="flex shrink-0 items-center gap-1">
                    <span className="font-mono text-[10px] text-muted-foreground">{repo.defaultBranch}</span>
                    {repo.private && (
                      <Badge variant="outline" className="px-1 py-0 text-[9px]">
                        private
                      </Badge>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

import { createFileRoute } from "@tanstack/react-router";
import { Building2, CheckCircle2 } from "lucide-react";
import { DangerZoneSection } from "~/components/org-settings/DangerZoneSection";
import { GeneralSection } from "~/components/org-settings/GeneralSection";
import { GitHubAppSection } from "~/components/org-settings/GitHubAppSection";
import { MembersAndInvitationsSection } from "~/components/org-settings/MembersAndInvitationsSection";
import { OrgSecretsSection } from "~/components/org-settings/OrgSecretsSection";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useAuthMe } from "~/lib/auth-query";
import { useOrgDetail } from "~/lib/org-query";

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

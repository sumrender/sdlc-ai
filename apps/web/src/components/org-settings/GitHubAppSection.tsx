import { useState } from "react";
import { Github } from "lucide-react";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { useGitHubAppInstallRedirect } from "~/lib/github-app-install";
import { useDeleteGitHubInstallation, useGitHubInstallations } from "~/lib/org-query";
import { InstallationCard } from "./InstallationCard";

export function GitHubAppSection({
  orgId,
  isAdmin,
  githubAppEnabled,
}: {
  orgId: string;
  isAdmin: boolean;
  githubAppEnabled: boolean;
}) {
  const installationsQuery = useGitHubInstallations(orgId);
  const deleteInstallation = useDeleteGitHubInstallation(orgId);
  const { start: startInstallRedirect, connecting, error: connectError } = useGitHubAppInstallRedirect();

  const [previewInstId, setPreviewInstId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const installations = installationsQuery.data ?? [];

  const handleInstallClick = () => startInstallRedirect(orgId, "/settings/org?github_app=connected");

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

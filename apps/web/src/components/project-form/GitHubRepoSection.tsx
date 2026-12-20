import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Github, Loader2, RefreshCw, XCircle } from "lucide-react";
import type { GitHubInstallationReposResponse } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useApi } from "~/lib/api-context";
import { useGitHubInstallationRepos, useGitHubInstallations } from "~/lib/org-query";
import type { useTestProjectConnection } from "~/lib/settings-query";
import { cn } from "~/lib/utils";
import { Field } from "./Field";

export type GitHubInstallationRepo = GitHubInstallationReposResponse["repos"][number];

export interface TestConnectionPanelProps {
  testConn: ReturnType<typeof useTestProjectConnection>;
  owner: string;
  repo: string;
  githubAppEnabled: boolean;
  githubInstallationId: string | null;
  selectedRepoFullName: string;
  /** Existing project id (edit mode); lets the API test with the project's stored credentials. */
  projectId: string | undefined;
}

/** Connection status line plus the "Test GitHub Connection" button. */
export function TestConnectionPanel({
  testConn,
  owner,
  repo,
  githubAppEnabled,
  githubInstallationId,
  selectedRepoFullName,
  projectId,
}: TestConnectionPanelProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 text-xs">
        {testConn.data ? (
          <div
            role={testConn.data.ok ? "status" : "alert"}
            className={cn(
              "flex items-center gap-1.5",
              testConn.data.ok ? "text-emerald-700" : "text-red-600",
            )}
          >
            {testConn.data.ok ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>Connected as {testConn.data.login ?? "unknown"}</span>
              </>
            ) : (
              <>
                <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{testConn.data.error ?? "Connection failed"}</span>
              </>
            )}
          </div>
        ) : testConn.isError ? (
          <p role="alert" className="text-red-600">{testConn.error.message}</p>
        ) : githubAppEnabled ? (
          <p className="text-[11px] text-muted-foreground">
            {selectedRepoFullName ? (
              <>
                Selected: <span className="font-mono text-foreground">{selectedRepoFullName}</span>
              </>
            ) : (
              "Don't see your repository? Grant access via Configure GitHub App."
            )}
          </p>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            Verify repository connectivity with the configured GitHub integration.
          </p>
        )}
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="project-test-connection-btn"
        disabled={
          !owner.trim() ||
          !repo.trim() ||
          (githubAppEnabled && !githubInstallationId && !projectId) ||
          testConn.isPending
        }
        onClick={() =>
          testConn.mutate({
            owner: owner.trim(),
            repo: repo.trim(),
            ...(githubInstallationId ? { githubInstallationId } : {}),
            ...(projectId ? { projectId } : {}),
          })
        }
      >
        {testConn.isPending ? "Testing…" : "Test GitHub Connection"}
      </Button>
    </div>
  );
}

export interface GitHubRepoSectionProps {
  activeOrgId: string | undefined;
  isEdit: boolean;
  isOrgAdmin: boolean;
  /** Existing project slug (edit mode), used as the post-install return path. */
  projectSlug: string | undefined;
  githubInstallationId: string | null;
  /** Pre-selects the first active installation when creating a project. */
  onAutoSelectInstallation: (installationId: string) => void;
  /** The user picked a different installation from the dropdown. */
  onInstallationChange: (installationId: string | null) => void;
  /** The user picked a repository from the installation's repo list. */
  onRepoPicked: (repo: GitHubInstallationRepo) => void;
  selectedRepoFullName: string;
  defaultBranch: string;
  /** Rendered beneath the pickers (the shared test-connection panel). */
  testConnection: ReactNode;
}

/**
 * GitHub App installation + repository picker. Mounted only when the GitHub
 * App integration is enabled for the deployment.
 */
export function GitHubRepoSection({
  activeOrgId,
  isEdit,
  isOrgAdmin,
  projectSlug,
  githubInstallationId,
  onAutoSelectInstallation,
  onInstallationChange,
  onRepoPicked,
  selectedRepoFullName,
  defaultBranch,
  testConnection,
}: GitHubRepoSectionProps) {
  const { client } = useApi();
  const [connectingInstall, setConnectingInstall] = useState(false);
  const [connectInstallError, setConnectInstallError] = useState<string | null>(null);

  const installationsQuery = useGitHubInstallations(activeOrgId, Boolean(activeOrgId));
  const installations = installationsQuery.data ?? [];
  const activeInstallations = useMemo(
    () => installations.filter((inst) => inst.suspendedAt === null),
    [installations],
  );
  const selectedInstallation = useMemo(
    () => installations.find((inst) => inst.id === githubInstallationId) ?? null,
    [installations, githubInstallationId],
  );
  const selectedInstallationSuspended = Boolean(selectedInstallation?.suspendedAt);

  useEffect(() => {
    if (!isEdit && !githubInstallationId && activeInstallations.length > 0) {
      onAutoSelectInstallation(activeInstallations[0]!.id);
    }
  }, [isEdit, githubInstallationId, activeInstallations, onAutoSelectInstallation]);

  const reposQuery = useGitHubInstallationRepos(
    activeOrgId,
    githubInstallationId ?? undefined,
    Boolean(activeOrgId && githubInstallationId && !selectedInstallationSuspended),
  );
  const fetchedRepos = reposQuery.data?.repos ?? [];
  const hasSelectedRepoInList = Boolean(
    selectedRepoFullName && fetchedRepos.some((r) => r.fullName === selectedRepoFullName),
  );

  const handleInstallGitHubApp = async () => {
    if (!activeOrgId) return;
    setConnectingInstall(true);
    setConnectInstallError(null);
    const returnTo =
      isEdit && projectSlug ? `/projects/${projectSlug}/settings` : "/projects/new?github_app=connected";
    try {
      const res = await client.getGitHubAppInstallUrl(activeOrgId, returnTo);
      window.location.assign(res.url);
    } catch (err) {
      setConnectInstallError(err instanceof Error ? err.message : String(err));
      setConnectingInstall(false);
    }
  };

  return (
    <div className="sm:col-span-2 rounded-lg border border-border bg-secondary/30 p-3.5">
      {installationsQuery.isPending ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          <span>Loading GitHub App installations…</span>
        </div>
      ) : installationsQuery.isError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-red-600">
          <span>Could not load GitHub App installations: {installationsQuery.error.message}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void installationsQuery.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : activeInstallations.length === 0 ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Github className="h-3.5 w-3.5" aria-hidden />
                <span>Connect GitHub App</span>
              </div>
              {installations.length > 0 ? (
                <p className="mt-1 text-xs text-amber-800">
                  Your organization&apos;s GitHub App installation is suspended. Unsuspend it in GitHub or manage
                  installations in{" "}
                  <Link to="/settings/org" className="font-medium text-blue-700 hover:underline">
                    Organization Settings
                  </Link>
                  .
                </p>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  Install the SDLC-AI GitHub App on your GitHub account or organization to select repositories —
                  no Personal Access Tokens required.
                </p>
              )}
              {!isOrgAdmin && installations.length === 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Ask an organization admin to install the GitHub App in{" "}
                  <Link to="/settings/org" className="font-medium text-blue-700 hover:underline">
                    Organization Settings
                  </Link>
                  .
                </p>
              )}
            </div>
            {isOrgAdmin && (
              <Button
                type="button"
                size="sm"
                data-testid="project-install-github-app-btn"
                disabled={connectingInstall}
                onClick={() => void handleInstallGitHubApp()}
              >
                <Github className="h-3.5 w-3.5" aria-hidden />
                {connectingInstall ? "Redirecting…" : "Install GitHub App"}
              </Button>
            )}
          </div>
          {isEdit && selectedRepoFullName && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>Current repository:</span>
              <Badge variant="outline" className="font-mono text-[11px]">
                {selectedRepoFullName}
              </Badge>
            </div>
          )}
          {connectInstallError && (
            <p role="alert" className="text-xs text-red-600">
              {connectInstallError}
            </p>
          )}
          {isEdit && selectedRepoFullName && (
            <div className="border-t border-border/70 pt-2.5">{testConnection}</div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Github className="h-3.5 w-3.5" aria-hidden />
              <span>GitHub Repository</span>
            </div>
            <div className="flex items-center gap-2">
              {githubInstallationId && !selectedInstallationSuspended && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => void reposQuery.refetch()}
                  disabled={reposQuery.isFetching}
                >
                  <RefreshCw
                    className={cn("h-3 w-3", reposQuery.isFetching && "animate-spin")}
                    aria-hidden
                  />
                  Refresh
                </Button>
              )}
              {isOrgAdmin ? (
                <button
                  type="button"
                  disabled={connectingInstall}
                  onClick={() => void handleInstallGitHubApp()}
                  className="text-[11px] font-medium text-blue-700 hover:underline disabled:opacity-50"
                >
                  {connectingInstall ? "Redirecting…" : "Configure GitHub App"}
                </button>
              ) : (
                <Link to="/settings/org" className="text-[11px] font-medium text-blue-700 hover:underline">
                  Manage installations
                </Link>
              )}
            </div>
          </div>

          {isEdit && !githubInstallationId && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
            >
              <span>
                This project is not yet linked to a GitHub App installation. Select an installation below to
                enable automatic short-lived GitHub tokens.
              </span>
              {selectedRepoFullName && (
                <Badge variant="outline" className="bg-white font-mono text-[11px]">
                  {selectedRepoFullName}
                </Badge>
              )}
            </div>
          )}

          {selectedInstallationSuspended && (
            <ErrorBanner>
              The currently linked GitHub App installation ({selectedInstallation?.accountLogin}) is suspended.
              Select an active installation below or unsuspend it on GitHub.
            </ErrorBanner>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Installation" htmlFor="pf-gh-installation" required={!isEdit}>
              <select
                id="pf-gh-installation"
                data-testid="project-github-installation-select"
                value={githubInstallationId ?? ""}
                onChange={(e) => onInstallationChange(e.target.value || null)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {isEdit && !githubInstallationId && (
                  <option value="" disabled>
                    Select an installation…
                  </option>
                )}
                {selectedInstallationSuspended && selectedInstallation && (
                  <option value={selectedInstallation.id} disabled>
                    {selectedInstallation.accountLogin} ({selectedInstallation.accountType} — Suspended)
                  </option>
                )}
                {activeInstallations.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.accountLogin} ({inst.accountType})
                  </option>
                ))}
              </select>
            </Field>

            <Field label="Repository" htmlFor="pf-gh-repo-picker" required={!isEdit}>
              <select
                id="pf-gh-repo-picker"
                data-testid="project-github-repo-select"
                disabled={!githubInstallationId || selectedInstallationSuspended || reposQuery.isPending}
                value={selectedRepoFullName}
                onChange={(e) => {
                  const picked = fetchedRepos.find((r) => r.fullName === e.target.value);
                  if (!picked) return;
                  onRepoPicked(picked);
                }}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                <option value="">
                  {!githubInstallationId
                    ? "Select an installation first…"
                    : reposQuery.isPending
                      ? "Loading repositories…"
                      : "Select a repository…"}
                </option>
                {isEdit && selectedRepoFullName && !hasSelectedRepoInList && (
                  <option value={selectedRepoFullName}>
                    {selectedRepoFullName} ({defaultBranch})
                  </option>
                )}
                {fetchedRepos.map((r) => (
                  <option key={r.id} value={r.fullName}>
                    {r.fullName} ({r.defaultBranch})
                  </option>
                ))}
              </select>
              {reposQuery.isError && (
                <p role="alert" className="mt-1 text-xs text-red-600">{reposQuery.error.message}</p>
              )}
            </Field>
          </div>

          {connectInstallError && (
            <p role="alert" className="text-xs text-red-600">
              {connectInstallError}
            </p>
          )}

          <div className="border-t border-border/70 pt-2.5">{testConnection}</div>
        </div>
      )}
    </div>
  );
}

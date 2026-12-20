import { ExternalLink, Github, Loader2, RefreshCw, Trash2 } from "lucide-react";
import type { GitHubInstallationDto } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useGitHubInstallationRepos } from "~/lib/org-query";
import { formatDateTime } from "~/lib/task-detail";

export function InstallationCard({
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

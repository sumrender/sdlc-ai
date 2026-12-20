import { Link } from "@tanstack/react-router";
import { CheckCircle2, XCircle } from "lucide-react";
import type { ProjectSettings } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";

export function GitHubConnectionSection({ settings }: { settings: ProjectSettings }) {
  const { project, github, githubInstallation, repos } = settings;

  return (
    <Section
      id="github-app"
      title="GitHub connection"
      aside={github.ok ? <Badge variant="success">Connected</Badge> : <Badge variant="destructive">Not connected</Badge>}
    >
      <div className="flex items-start gap-3">
        {github.ok ? (
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" aria-hidden />
        ) : (
          <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" aria-hidden />
        )}
        <div className="min-w-0 text-sm">
          {githubInstallation && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <Badge variant="info" className="text-[10px]">
                GitHub App: {githubInstallation.accountLogin} ({githubInstallation.accountType})
              </Badge>
              {githubInstallation.suspendedAt && (
                <Badge variant="destructive" className="text-[10px]">
                  Installation suspended
                </Badge>
              )}
            </div>
          )}
          {github.ok ? (
            <>
              <p>
                Authenticated as <span className="font-mono text-xs">{github.login ?? "unknown"}</span> with access to{" "}
                <span className="font-mono text-xs">
                  {project.owner}/{project.repo}
                </span>
                .
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Issues, branches, pull requests, and merges are made through this identity.</p>
            </>
          ) : (
            <>
              <p className="text-red-700">The control plane cannot reach GitHub.</p>
              {github.error && (
                <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg bg-red-50 px-2 py-1.5 font-mono text-xs text-red-700">
                  {github.error}
                </pre>
              )}
              {!githubInstallation && (
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Click <span className="font-medium text-foreground">Edit Project</span> to connect a GitHub App
                  installation, or install the GitHub App in{" "}
                  <Link to="/settings/org" className="text-blue-700 hover:underline">
                    Organization Settings
                  </Link>
                  .
                </p>
              )}
            </>
          )}
        </div>
      </div>
      {repos.length > 0 && (
        <div className="mt-3 border-t border-border pt-3">
          <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Repositories</h3>
          <ul className="space-y-1.5">
            {repos.map((repo) => (
              <li key={repo.key} className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-mono">
                  {repo.owner}/{repo.repo}
                </span>
                <span className="text-muted-foreground">default branch {repo.defaultBranch}</span>
                {repo.isPrimary && (
                  <Badge variant="secondary" className="text-[10px]">
                    Primary
                  </Badge>
                )}
                {repo.connection === "installation" && (
                  <Badge variant="success" className="text-[10px]">
                    GitHub App
                  </Badge>
                )}
                {repo.connection === "installation_suspended" && (
                  <Badge variant="destructive" className="text-[10px]">
                    Installation suspended
                  </Badge>
                )}
                {repo.connection === "token_fallback" && (
                  <Badge variant="info" className="text-[10px]">
                    Project token
                  </Badge>
                )}
                {repo.connection === "unconnected" && (
                  <Badge variant="destructive" className="text-[10px]">
                    Not connected
                  </Badge>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

import { ExternalLink, RefreshCw } from "lucide-react";
import { matchesCheckFilter, type GitHubWorkflowSummary, type StageConfig } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { safeHttpUrl } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

export function isWorkflowGatedByPipeline(
  wf: GitHubWorkflowSummary,
  pipeline: readonly StageConfig[],
): boolean {
  const fileStem = wf.path
    .split("/")
    .pop()
    ?.replace(/\.ya?ml$/i, "");
  return pipeline.some((stage) => {
    if (stage.kind !== "GITHUB_CHECKS") return false;
    if (matchesCheckFilter(wf.name, stage.include, stage.exclude)) return true;
    if (fileStem && matchesCheckFilter(fileStem, stage.include, stage.exclude)) return true;
    return false;
  });
}

export function GitHubWorkflowsSection({
  githubOk,
  pipeline,
  workflows,
  error,
  isPending,
  isFetching,
  onRefresh,
}: {
  githubOk: boolean;
  pipeline: readonly StageConfig[];
  workflows: readonly GitHubWorkflowSummary[];
  error: string | null;
  isPending: boolean;
  isFetching: boolean;
  onRefresh: () => void;
}) {
  const prCount = workflows.filter((w) => w.runsOnPullRequest).length;

  return (
    <Section
      id="workflows"
      title="GitHub PR Workflows"
      className="scroll-mt-28 lg:col-span-2"
      aside={
        <div className="flex items-center gap-2">
          {githubOk && !isPending && (
            <span className="text-xs text-muted-foreground">
              {workflows.length} total · {prCount} on PR
            </span>
          )}
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={!githubOk || isFetching}>
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} aria-hidden /> Refresh
          </Button>
        </div>
      }
    >
      {!githubOk ? (
        <p className="text-sm text-muted-foreground">Connect GitHub to inspect repository workflows.</p>
      ) : isPending ? (
        <p className="text-sm text-muted-foreground">Loading workflows from GitHub…</p>
      ) : error ? (
        <ErrorBanner className="rounded-lg">Could not load GitHub workflows: {error}</ErrorBanner>
      ) : workflows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No GitHub Actions workflows found in this repository.</p>
      ) : (
        <div className="grid gap-2 md:grid-cols-2">
          {workflows.map((wf) => {
            const href = safeHttpUrl(wf.htmlUrl);
            const gated = wf.runsOnPullRequest && isWorkflowGatedByPipeline(wf, pipeline);
            return (
              <div key={wf.id} className="flex flex-col gap-1.5 rounded-lg border border-border p-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:underline"
                      >
                        {wf.name} <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
                      </a>
                    ) : (
                      <span className="font-semibold">{wf.name}</span>
                    )}
                    <p className="truncate font-mono text-[11px] text-muted-foreground" title={wf.path}>
                      {wf.path}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    <Badge variant={wf.state === "active" ? "success" : "secondary"} className="text-[10px]">
                      {wf.state}
                    </Badge>
                    {wf.runsOnPullRequest && (
                      <Badge variant={gated ? "info" : "outline"} className="text-[10px]">
                        {gated ? "Gated by SDLC" : "Runs on PR (ungated)"}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {wf.triggers.length > 0 ? (
                    wf.triggers.map((tr) => (
                      <Badge
                        key={tr}
                        variant={tr === "pull_request" || tr === "pull_request_target" ? "secondary" : "outline"}
                        className="font-mono text-[10px]"
                      >
                        on: {tr}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[11px] text-muted-foreground">No active YAML triggers detected</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

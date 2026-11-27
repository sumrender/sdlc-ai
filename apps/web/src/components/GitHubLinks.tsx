import { CircleDot, Clapperboard, GitBranch, GitMerge, GitPullRequest } from "lucide-react";
import type { TaskDetail } from "@sdlc-ai/shared";
import { safeHttpUrl, taskPrReportLinks } from "~/lib/task-detail";

export interface GitHubLinksProps {
  task: Pick<
    TaskDetail,
    "issueNumber" | "issueUrl" | "branchName" | "pullRequestNumber" | "pullRequestUrl" | "mergedCommitSha" | "events"
  >;
}

/** Links to the GitHub Issue, branch, and PR as each comes to exist. */
export function GitHubLinks({ task }: GitHubLinksProps) {
  const safeIssueUrl = safeHttpUrl(task.issueUrl);
  const safePrUrl = safeHttpUrl(task.pullRequestUrl);
  const repoUrl = safeIssueUrl?.replace(/\/issues\/\d+$/, "") ?? safePrUrl?.replace(/\/pull\/\d+$/, "") ?? null;
  const encodedBranch = task.branchName
    ? task.branchName.split("/").map(encodeURIComponent).join("/")
    : null;
  const branchUrl = repoUrl && encodedBranch ? safeHttpUrl(`${repoUrl}/tree/${encodedBranch}`) : null;
  const commitUrl =
    repoUrl && task.mergedCommitSha ? safeHttpUrl(`${repoUrl}/commit/${encodeURIComponent(task.mergedCommitSha)}`) : null;
  const { commentUrl } = taskPrReportLinks(task);
  const safeCommentUrl = safeHttpUrl(commentUrl);

  const rows: Array<{ icon: typeof CircleDot; label: string; value: string | null; href: string | null; pending: string }> = [
    {
      icon: CircleDot,
      label: "Issue",
      value: task.issueNumber ? `#${task.issueNumber}` : null,
      href: safeIssueUrl,
      pending: task.pullRequestNumber ? "PR-adopted" : "Not yet opened",
    },
    { icon: GitBranch, label: "Branch", value: task.branchName, href: branchUrl, pending: "Created in Development" },
    {
      icon: GitPullRequest,
      label: "Pull request",
      value: task.pullRequestNumber ? `#${task.pullRequestNumber}` : null,
      href: safePrUrl,
      pending: "Opened by the Developer",
    },
    {
      icon: GitMerge,
      label: "Merged commit",
      value: task.mergedCommitSha ? task.mergedCommitSha.slice(0, 7) : null,
      href: commitUrl,
      pending: "After Approval",
    },
    {
      icon: Clapperboard,
      label: "Verify report",
      value: commentUrl ? "PR comment" : null,
      href: safeCommentUrl,
      pending: "Posted after verification",
    },
  ];

  return (
    <dl className="grid min-w-0 grid-cols-1 gap-2.5 text-sm">
      {rows.map(({ icon: Icon, label, value, href, pending }) => (
        <div key={label} className="flex min-w-0 items-center gap-2.5">
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <dt className="w-28 shrink-0 text-xs text-muted-foreground">{label}</dt>
          <dd className="min-w-0 truncate font-mono text-xs">
            {value ? (
              href ? (
                <a href={href} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline" title={value}>
                  {value}
                </a>
              ) : (
                <span title={value}>{value}</span>
              )
            ) : (
              <span className="font-sans text-muted-foreground">{pending}</span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

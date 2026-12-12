import { Octokit } from "octokit";
import { redactSecrets, type GitHubWorkflowSummary } from "@sdlc-ai/shared";
import type {
  VcsCheckAnnotation,
  VcsCheckRun,
  VcsConnectionStatus,
  VcsCreateIssueInput,
  VcsCreateOrUpdatePrInput,
  VcsIssueDetail,
  VcsIssueRef,
  VcsMergePrInput,
  VcsPrDetail,
  VcsPrRef,
  VcsProvider,
} from "../ports.js";

export type OctokitFactory = (token: string) => Octokit;

function slugifyBranchTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "task";
}

/**
 * Renders a git branch name from a `ProjectConfigV3.vcs.branchTemplate`,
 * substituting `{{id}}`, `{{slug}}`, and `{{issueNumber}}` and sanitizing
 * the result into a valid git ref segment.
 */
export function renderBranchName(
  template: string,
  taskId: string,
  title: string,
  issueNumber?: number | null,
): string {
  const shortId = taskId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) || "task";
  const slug = slugifyBranchTitle(title);
  const issueStr = issueNumber != null ? String(issueNumber) : "";

  let rendered = template
    .replace(/\{\{\s*id\s*\}\}/g, shortId)
    .replace(/\{\{\s*slug\s*\}\}/g, slug)
    .replace(/\{\{\s*issueNumber\s*\}\}/g, issueStr);

  // Clean up separator artifacts when {{issueNumber}} is empty and sanitize characters.
  rendered = rendered
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9/_.-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/\/{2,}/g, "/")
    .replace(/--+/g, "-")
    .replace(/\/[-_.]+/g, "/")
    .replace(/[-_.]+\//g, "/")
    .replace(/^[/.-]+|[/.-]+$/g, "");

  if (rendered.endsWith(".lock")) {
    rendered = `${rendered.slice(0, -5)}-lock`;
  }

  return rendered || `task/${shortId}-${slug}`;
}

export class GitHubApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

function redactError(err: unknown, token: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const safe = redactSecrets(raw, token ? [token] : []);
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return new GitHubApiError(safe, typeof status === "number" ? status : undefined);
  }
  return new GitHubApiError(safe);
}

function isNotFoundError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404;
}

function isBranchMissingError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status = (err as { status?: unknown }).status;
  return status === 404 || status === 422;
}

/** Statuses GitHub uses to refuse a merge (not mergeable, head changed, already merged). */
function isMergeRejectedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status = (err as { status?: unknown }).status;
  return status === 405 || status === 409 || status === 422;
}

/** GitHub's 422 for a PR whose head has nothing the base lacks. */
function isNoCommitsBetweenError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ((err as { status?: unknown }).status !== 422) return false;
  const message = err instanceof Error ? err.message : "";
  return /no commits between/i.test(message);
}

const FAILED_CHECK_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "cancelled"]);

function stripYamlInlineComment(raw: string): string {
  return raw.replace(/\s+#.*$/, "").trim();
}

function unquoteYamlToken(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Extracts GitHub Actions event trigger names from a workflow YAML file's `on:` section
 * without needing a full YAML parser dependency.
 */
export function parseWorkflowTriggers(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const triggers = new Set<string>();
  let inOnBlock = false;
  let onChildIndent: number | null = null;

  for (const rawLine of lines) {
    const withoutCr = rawLine.replace(/\r$/, "");
    if (/^\s*$/.test(withoutCr) || /^\s*#/.test(withoutCr)) continue;

    const indentMatch = withoutCr.match(/^(\s*)(.*)$/);
    const indent = indentMatch?.[1]?.length ?? 0;
    const content = indentMatch?.[2] ?? "";

    if (!inOnBlock) {
      if (indent === 0) {
        const onMatch = content.match(/^["']?on["']?\s*:\s*(.*)$/);
        if (onMatch) {
          const rest = stripYamlInlineComment(onMatch[1] ?? "");
          if (rest.startsWith("[") && rest.endsWith("]")) {
            for (const item of rest.slice(1, -1).split(",")) {
              const name = unquoteYamlToken(item);
              if (name) triggers.add(name);
            }
            return [...triggers];
          }
          if (rest.length > 0) {
            const name = unquoteYamlToken(rest);
            if (name) triggers.add(name);
            return [...triggers];
          }
          inOnBlock = true;
          onChildIndent = null;
        }
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (onChildIndent === null) {
      onChildIndent = indent;
    }
    if (indent === onChildIndent) {
      const listMatch = content.match(/^-\s*(.+)$/);
      if (listMatch?.[1]) {
        const name = unquoteYamlToken(stripYamlInlineComment(listMatch[1]));
        if (name) triggers.add(name);
        continue;
      }
      const keyMatch = content.match(/^([A-Za-z0-9_.-]+)\s*:/);
      if (keyMatch?.[1]) {
        triggers.add(keyMatch[1]);
      }
    }
  }

  return [...triggers];
}

function normalizeCheckStatus(raw: string): VcsCheckRun["status"] {
  if (raw === "completed") return "completed";
  if (raw === "in_progress") return "in_progress";
  return "queued";
}

export class GitHubVcsProvider implements VcsProvider {
  private readonly createOctokit: OctokitFactory;

  constructor(createOctokit?: OctokitFactory) {
    this.createOctokit = createOctokit ?? ((token) => new Octokit({ auth: token }));
  }

  private client(token: string): Octokit {
    if (!token || token.trim().length === 0) {
      throw new Error("Missing GitHub credentials. Connect a GitHub App installation in Project Settings.");
    }
    return this.createOctokit(token);
  }

  async createIssue(input: VcsCreateIssueInput, token: string): Promise<VcsIssueRef> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.issues.create({
        owner: input.owner,
        repo: input.repo,
        title: input.title,
        body: input.body,
      });
      return { number: data.number, url: data.html_url };
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async getIssue(
    input: { owner: string; repo: string; issueNumber: number },
    token: string,
  ): Promise<VcsIssueDetail> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.issues.get({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.issueNumber,
      });
      if (data.pull_request) {
        throw new Error(`#${input.issueNumber} is a pull request, not an issue; use pullRef instead`);
      }
      return {
        number: data.number,
        title: data.title,
        body: data.body ?? "",
        url: data.html_url,
        state: data.state,
      };
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async commentOnIssue(
    input: { owner: string; repo: string; issueNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.issues.createComment({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.issueNumber,
        body: input.body,
      });
      return { id: data.id, url: data.html_url };
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async closeIssue(input: { owner: string; repo: string; issueNumber: number }, token: string): Promise<void> {
    try {
      const octokit = this.client(token);
      await octokit.rest.issues.update({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.issueNumber,
        state: "closed",
      });
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async createOrUpdatePr(input: VcsCreateOrUpdatePrInput, token: string): Promise<VcsPrRef> {
    try {
      const octokit = this.client(token);
      const { data: existingList } = await octokit.rest.pulls.list({
        owner: input.owner,
        repo: input.repo,
        head: `${input.owner}:${input.head}`,
        state: "open",
        per_page: 1,
      });
      const existing = existingList[0];
      if (existing) {
        const { data: updated } = await octokit.rest.pulls.update({
          owner: input.owner,
          repo: input.repo,
          pull_number: existing.number,
          title: input.title,
          body: input.body,
        });
        return { number: updated.number, url: updated.html_url, created: false };
      }

      const { data: created } = await octokit.rest.pulls.create({
        owner: input.owner,
        repo: input.repo,
        head: input.head,
        base: input.base,
        title: input.title,
        body: input.body,
      });
      return { number: created.number, url: created.html_url, created: true };
    } catch (err) {
      if (isNoCommitsBetweenError(err)) {
        throw new GitHubApiError(
          `Cannot open a pull request: branch "${input.head}" has no commits that "${input.base}" lacks (nothing was pushed, or the changes are already on "${input.base}").`,
          422,
        );
      }
      throw redactError(err, token);
    }
  }

  async getPullRequest(
    input: { owner: string; repo: string; pullNumber: number },
    token: string,
  ): Promise<VcsPrDetail> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.pulls.get({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
      });
      return {
        number: data.number,
        title: data.title,
        body: data.body ?? "",
        url: data.html_url,
        state: data.state,
        head: data.head.ref,
        base: data.base.ref,
        merged: data.merged_at != null,
        mergeCommitSha: data.merged_at != null ? (data.merge_commit_sha ?? null) : null,
      };
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async commentOnPr(
    input: { owner: string; repo: string; pullNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.issues.createComment({
        owner: input.owner,
        repo: input.repo,
        issue_number: input.pullNumber,
        body: input.body,
      });
      return { id: data.id, url: data.html_url };
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async closePullRequest(
    input: { owner: string; repo: string; pullNumber: number },
    token: string,
  ): Promise<void> {
    try {
      const octokit = this.client(token);
      await octokit.rest.pulls.update({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
        state: "closed",
      });
    } catch (err) {
      throw redactError(err, token);
    }
  }

  /**
   * Idempotent merge: a PR that is already merged (an earlier attempt landed but its result was never
   * persisted) resolves to its existing merge commit instead of failing. GitHub answers a repeated merge
   * with 405/409/422 depending on the PR's state, so the PR itself is re-read rather than the message parsed.
   */
  async mergePr(input: VcsMergePrInput, token: string): Promise<{ sha: string }> {
    let octokit: Octokit | null = null;
    try {
      octokit = this.client(token);
      const { data } = await octokit.rest.pulls.merge({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
        merge_method: input.mergeMethod ?? "squash",
        commit_title: input.commitTitle,
      });
      if (!data.merged || !data.sha) {
        throw new Error(`Merge of PR #${input.pullNumber} was not completed: ${data.message}`);
      }
      return { sha: data.sha };
    } catch (err) {
      if (octokit && isMergeRejectedError(err)) {
        const existing = await octokit.rest.pulls
          .get({ owner: input.owner, repo: input.repo, pull_number: input.pullNumber })
          .then((res) => res.data)
          .catch(() => null);
        if (existing?.merged_at != null && existing.merge_commit_sha) {
          return { sha: existing.merge_commit_sha };
        }
      }
      throw redactError(err, token);
    }
  }

  async deleteBranch(input: { owner: string; repo: string; branch: string }, token: string): Promise<void> {
    try {
      const octokit = this.client(token);
      await octokit.rest.git.deleteRef({
        owner: input.owner,
        repo: input.repo,
        ref: `heads/${input.branch}`,
      });
    } catch (err) {
      if (isBranchMissingError(err)) return;
      throw redactError(err, token);
    }
  }

  async branchExists(input: { owner: string; repo: string; branch: string }, token: string): Promise<boolean> {
    try {
      const octokit = this.client(token);
      await octokit.rest.repos.getBranch({
        owner: input.owner,
        repo: input.repo,
        branch: input.branch,
      });
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw redactError(err, token);
    }
  }

  async getBranchHeadSha(
    input: { owner: string; repo: string; branch: string },
    token: string,
  ): Promise<string | null> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.git.getRef({
        owner: input.owner,
        repo: input.repo,
        ref: `heads/${input.branch}`,
      });
      return data.object.sha;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw redactError(err, token);
    }
  }

  async getDefaultBranchSha(
    input: { owner: string; repo: string; defaultBranch: string },
    token: string,
  ): Promise<string> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.git.getRef({
        owner: input.owner,
        repo: input.repo,
        ref: `heads/${input.defaultBranch}`,
      });
      return data.object.sha;
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async listChangedFilesOnBranch(
    input: { owner: string; repo: string; base: string; head: string },
    token: string,
  ): Promise<string[]> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
        owner: input.owner,
        repo: input.repo,
        basehead: `${input.base}...${input.head}`,
      });
      return (data.files ?? []).map((f) => f.filename);
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async getPullRequestFiles(
    input: { owner: string; repo: string; pullNumber: number },
    token: string,
  ): Promise<string[]> {
    try {
      const octokit = this.client(token);
      const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
        per_page: 100,
      });
      return files.map((f) => f.filename);
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async listCommitChecks(
    input: { owner: string; repo: string; ref: string },
    token: string,
  ): Promise<VcsCheckRun[]> {
    try {
      const octokit = this.client(token);
      const [checkRunsRes, combinedStatusRes] = await Promise.all([
        octokit.rest.checks.listForRef({
          owner: input.owner,
          repo: input.repo,
          ref: input.ref,
          per_page: 100,
        }),
        octokit.rest.repos.getCombinedStatusForRef({
          owner: input.owner,
          repo: input.repo,
          ref: input.ref,
          per_page: 100,
        }),
      ]);

      // Keep the latest run (highest id) per check name.
      const latestByName = new Map<string, (typeof checkRunsRes.data.check_runs)[number]>();
      for (const run of checkRunsRes.data.check_runs) {
        const existing = latestByName.get(run.name);
        if (!existing || run.id > existing.id) {
          latestByName.set(run.name, run);
        }
      }

      const out: VcsCheckRun[] = await Promise.all(
        [...latestByName.values()].map(async (run) => {
          const status = normalizeCheckStatus(run.status);
          const conclusion = run.conclusion ?? null;
          let annotations: VcsCheckAnnotation[] = [];
          if (status === "completed" && conclusion && FAILED_CHECK_CONCLUSIONS.has(conclusion)) {
            const annRes = await octokit.rest.checks
              .listAnnotations({
                owner: input.owner,
                repo: input.repo,
                check_run_id: run.id,
                per_page: 20,
              })
              .catch(() => null);
            if (annRes) {
              annotations = annRes.data.map((a) => ({
                path: a.path,
                startLine: a.start_line,
                level: a.annotation_level ?? "failure",
                message: a.message ?? "",
              }));
            }
          }
          return {
            id: String(run.id),
            name: run.name,
            source: "check_run",
            status,
            conclusion,
            htmlUrl: run.html_url ?? null,
            title: run.output?.title ?? null,
            summary: run.output?.summary ?? null,
            annotations,
          };
        }),
      );

      for (const st of combinedStatusRes.data.statuses) {
        if (latestByName.has(st.context)) continue;
        const isPending = st.state === "pending";
        out.push({
          id: `status-${st.id}`,
          name: st.context,
          source: "commit_status",
          status: isPending ? "in_progress" : "completed",
          conclusion: isPending ? null : st.state === "success" ? "success" : "failure",
          htmlUrl: st.target_url ?? null,
          title: null,
          summary: st.description ?? null,
          annotations: [],
        });
      }

      return out;
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async listWorkflows(
    input: { owner: string; repo: string; ref?: string },
    token: string,
  ): Promise<GitHubWorkflowSummary[]> {
    try {
      const octokit = this.client(token);
      const { data } = await octokit.rest.actions.listRepoWorkflows({
        owner: input.owner,
        repo: input.repo,
        per_page: 100,
      });

      const yamlWorkflows = data.workflows
        .filter((wf) => wf.path.startsWith(".github/workflows/"))
        .slice(0, 15);
      const triggersByPath = new Map<string, string[]>();

      await Promise.all(
        yamlWorkflows.map(async (wf) => {
          try {
            const res = await octokit.rest.repos.getContent({
              owner: input.owner,
              repo: input.repo,
              path: wf.path,
              ref: input.ref,
            });
            const file = res.data as { type?: string; content?: string; encoding?: string };
            if (file.type === "file" && typeof file.content === "string") {
              const yamlText =
                file.encoding === "base64"
                  ? Buffer.from(file.content, "base64").toString("utf8")
                  : file.content;
              triggersByPath.set(wf.path, parseWorkflowTriggers(yamlText));
            }
          } catch {
            // Missing on branch or unreadable workflow file; keep empty triggers.
          }
        }),
      );

      const summaries: GitHubWorkflowSummary[] = data.workflows.map((wf) => {
        const triggers = triggersByPath.get(wf.path) ?? [];
        const runsOnPullRequest =
          triggers.includes("pull_request") || triggers.includes("pull_request_target");
        return {
          id: wf.id,
          name: wf.name,
          path: wf.path,
          state: wf.state,
          htmlUrl: wf.html_url ?? null,
          triggers,
          runsOnPullRequest,
        };
      });

      return summaries.sort((a, b) => {
        const aRank = (a.state === "active" ? 0 : 2) + (a.runsOnPullRequest ? 0 : 1);
        const bRank = (b.state === "active" ? 0 : 2) + (b.runsOnPullRequest ? 0 : 1);
        if (aRank !== bRank) return aRank - bRank;
        return a.name.localeCompare(b.name);
      });
    } catch (err) {
      throw redactError(err, token);
    }
  }

  async testConnection(input: { owner: string; repo: string }, token: string): Promise<VcsConnectionStatus> {
    try {
      const octokit = this.client(token);
      await octokit.rest.repos.get({ owner: input.owner, repo: input.repo });
      let login = "github-token";
      try {
        const userRes = await octokit.rest.users.getAuthenticated();
        login = userRes.data.login;
      } catch (userErr) {
        const status =
          typeof userErr === "object" && userErr !== null
            ? (userErr as { status?: unknown }).status
            : undefined;
        const message = userErr instanceof Error ? userErr.message : String(userErr);
        if (status === 403 || message.includes("Resource not accessible by integration")) {
          login = "github-app[bot]";
        }
      }
      return {
        ok: true,
        login,
      };
    } catch (err) {
      return {
        ok: false,
        error: redactError(err, token).message,
      };
    }
  }
}

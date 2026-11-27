import { Octokit } from "octokit";
import { redactSecrets } from "@sdlc-ai/shared";
import type {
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

export class GitHubVcsProvider implements VcsProvider {
  private readonly createOctokit: OctokitFactory;

  constructor(createOctokit?: OctokitFactory) {
    this.createOctokit = createOctokit ?? ((token) => new Octokit({ auth: token }));
  }

  private client(token: string): Octokit {
    if (!token || token.trim().length === 0) {
      throw new Error("Missing GitHub token. Add GITHUB_TOKEN in Project Settings.");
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

  async mergePr(input: VcsMergePrInput, token: string): Promise<{ sha: string }> {
    try {
      const octokit = this.client(token);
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

  async testConnection(input: { owner: string; repo: string }, token: string): Promise<VcsConnectionStatus> {
    try {
      const octokit = this.client(token);
      await octokit.rest.repos.get({ owner: input.owner, repo: input.repo });
      const userRes = await octokit.rest.users.getAuthenticated().catch(() => null);
      return {
        ok: true,
        login: userRes?.data.login ?? "github-token",
      };
    } catch (err) {
      return {
        ok: false,
        error: redactError(err, token).message,
      };
    }
  }
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Octokit } from "octokit";
import { GitHubApiError, GitHubVcsProvider } from "./github.js";

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

interface PullsStub {
  list?: () => Promise<{ data: Array<{ number: number }> }>;
  create?: () => Promise<{ data: { number: number; html_url: string } }>;
  update?: () => Promise<{ data: { number: number; html_url: string } }>;
  merge?: () => Promise<{ data: { merged: boolean; sha: string; message: string } }>;
  get?: () => Promise<{ data: Record<string, unknown> }>;
}

function providerWith(pulls: PullsStub): GitHubVcsProvider {
  const client = { rest: { pulls } } as unknown as Octokit;
  return new GitHubVcsProvider(() => client);
}

const pr = (overrides: Record<string, unknown>) => ({
  number: 7,
  title: "T",
  body: "B",
  html_url: "https://github.com/acme/widget/pull/7",
  state: "closed",
  head: { ref: "task/x" },
  base: { ref: "main" },
  merged_at: null,
  merge_commit_sha: null,
  ...overrides,
});

describe("GitHubVcsProvider pull request edge cases", () => {
  it("reports the merge commit of a merged PR and none for an open one", async () => {
    const merged = providerWith({
      get: async () => ({ data: pr({ merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "abc123" }) }),
    });
    const detail = await merged.getPullRequest({ owner: "acme", repo: "widget", pullNumber: 7 }, "tok");
    assert.equal(detail.merged, true);
    assert.equal(detail.mergeCommitSha, "abc123");

    // GitHub also fills merge_commit_sha with a test-merge commit on open PRs: it must not be reported.
    const open = providerWith({ get: async () => ({ data: pr({ state: "open", merge_commit_sha: "testmerge" }) }) });
    const openDetail = await open.getPullRequest({ owner: "acme", repo: "widget", pullNumber: 7 }, "tok");
    assert.equal(openDetail.merged, false);
    assert.equal(openDetail.mergeCommitSha, null);
  });

  it("mergePr resolves to the existing merge commit when GitHub refuses because the PR is already merged", async () => {
    let merges = 0;
    const provider = providerWith({
      merge: async () => {
        merges += 1;
        throw httpError(405, "Pull Request is not mergeable");
      },
      get: async () => ({ data: pr({ merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "abc123" }) }),
    });
    const result = await provider.mergePr({ owner: "acme", repo: "widget", pullNumber: 7 }, "tok");
    assert.deepEqual(result, { sha: "abc123" });
    assert.equal(merges, 1);
  });

  it("mergePr still fails when the PR is refused and not merged, with the token redacted", async () => {
    const provider = providerWith({
      merge: async () => {
        throw httpError(405, "Pull Request is not mergeable (token tok-secret-value)");
      },
      get: async () => ({ data: pr({ state: "open" }) }),
    });
    await assert.rejects(
      () => provider.mergePr({ owner: "acme", repo: "widget", pullNumber: 7 }, "tok-secret-value"),
      (err: unknown) =>
        err instanceof GitHubApiError &&
        err.status === 405 &&
        /not mergeable/.test(err.message) &&
        !err.message.includes("tok-secret-value"),
    );
  });

  it("createOrUpdatePr turns the 'No commits between' 422 into a clear, typed error", async () => {
    const provider = providerWith({
      list: async () => ({ data: [] }),
      create: async () => {
        throw httpError(
          422,
          'Validation Failed: {"resource":"PullRequest","code":"custom","message":"No commits between main and task/x"}',
        );
      },
    });
    await assert.rejects(
      () =>
        provider.createOrUpdatePr(
          { owner: "acme", repo: "widget", head: "task/x", base: "main", title: "T", body: "B" },
          "tok",
        ),
      (err: unknown) =>
        err instanceof GitHubApiError &&
        err.status === 422 &&
        /^Cannot open a pull request: branch "task\/x" has no commits that "main" lacks/.test(err.message),
    );

    // Any other 422 keeps GitHub's own message.
    const other = providerWith({
      list: async () => ({ data: [] }),
      create: async () => {
        throw httpError(422, "Validation Failed: head sha can't be blank");
      },
    });
    await assert.rejects(
      () =>
        other.createOrUpdatePr(
          { owner: "acme", repo: "widget", head: "task/x", base: "main", title: "T", body: "B" },
          "tok",
        ),
      (err: unknown) => err instanceof GitHubApiError && /head sha can't be blank/.test(err.message),
    );
  });
});

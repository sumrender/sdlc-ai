import type { DeployTargetConfig } from "@sdlc-ai/shared";
import type { DeployPollContext, DeployPollResult, DeployProvider } from "../ports.js";
import { matchesCommitSha, resolveConfigString, safeSecretError } from "./deploy-utils.js";

interface GitHubWorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  head_sha: string;
  html_url: string;
  path?: string;
}

export class GitHubActionsDeployProvider implements DeployProvider {
  readonly id = "github-actions" as const;

  async triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    context: DeployPollContext,
  ): Promise<DeployPollResult> {
    const fetchFn = context.fetch ?? fetch;
    const publicUrl = target.config.url ?? target.config.publicUrl ?? null;
    const secretsForRedaction = context.vcsToken
      ? { ...context.secrets, __vcsToken: context.vcsToken }
      : context.secrets;

    let token: string | null;
    try {
      token =
        resolveConfigString(target.config, "token", context.secrets, ["GITHUB_TOKEN"]) ??
        context.vcsToken?.trim() ??
        null;
    } catch (err) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: safeSecretError(err, secretsForRedaction),
      };
    }

    if (!token) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: "GitHub Actions deploy target requires GITHUB_TOKEN",
      };
    }

    const owner = target.config.owner?.trim() || context.owner;
    const repo = target.config.repo?.trim() || context.repo;
    const workflowFile = target.config.workflowFile?.trim();

    const url = workflowFile
      ? `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(commitSha)}&per_page=20`
      : `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?head_sha=${encodeURIComponent(commitSha)}&per_page=20`;

    try {
      const res = await fetchFn(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "sdlc-ai-control-plane",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return {
          status: "PENDING",
          url: publicUrl,
          providerRef: null,
          error: `github-actions ${res.status}`,
        };
      }

      const body = (await res.json()) as { workflow_runs?: GitHubWorkflowRun[] };
      const runs = (body.workflow_runs ?? []).filter((run) => {
        if (!matchesCommitSha(run.head_sha, commitSha)) return false;
        if (workflowFile && run.path && !run.path.endsWith(workflowFile)) return false;
        return true;
      });

      const latest = runs[0];
      if (!latest) {
        return { status: "PENDING", url: publicUrl, providerRef: null };
      }

      const runUrl = publicUrl ?? latest.html_url;
      const ref = String(latest.id);

      if (latest.status !== "completed") {
        return { status: "BUILDING", url: runUrl, providerRef: ref };
      }

      if (latest.conclusion === "success") {
        return { status: "LIVE", url: runUrl, providerRef: ref };
      }

      return {
        status: "FAILED",
        url: runUrl,
        providerRef: ref,
        error: `Workflow run ${latest.conclusion ?? "failed"}`,
      };
    } catch (err) {
      return {
        status: "PENDING",
        url: publicUrl,
        providerRef: null,
        error: safeSecretError(err, secretsForRedaction),
      };
    }
  }
}

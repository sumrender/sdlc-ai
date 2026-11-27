import type { DeployTargetConfig } from "@sdlc-ai/shared";
import type { DeployPollContext, DeployPollResult, DeployProvider } from "../ports.js";
import { matchesCommitSha, resolveConfigString, safeSecretError } from "./deploy-utils.js";

interface CloudflareBuild {
  build_uuid?: string;
  status?: string;
  build_outcome?: string | null;
  build_trigger_metadata?: { commit_hash?: string };
}

interface CloudflareWorkerDeployment {
  id?: string;
  created_on?: string;
  annotations?: Record<string, string>;
}

function mapBuildStatus(build: CloudflareBuild): DeployPollResult["status"] {
  if (build.status === "stopped") return build.build_outcome === "success" ? "LIVE" : "FAILED";
  if (build.status === "running" || build.status === "initializing") return "BUILDING";
  return "PENDING";
}

export class CloudflareDeployProvider implements DeployProvider {
  readonly id = "cloudflare-worker" as const;

  async triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    context: DeployPollContext,
  ): Promise<DeployPollResult> {
    const fetchFn = context.fetch ?? fetch;
    const publicUrl = target.config.url ?? target.config.publicUrl ?? null;

    let workerName: string | null;
    let accountId: string | null;
    let apiToken: string | null;
    try {
      workerName = resolveConfigString(target.config, "workerName", context.secrets);
      accountId = resolveConfigString(target.config, "accountId", context.secrets, [
        "CLOUDFLARE_ACCOUNT_ID",
        "CF_ACCOUNT_ID",
      ]);
      apiToken = resolveConfigString(target.config, "apiToken", context.secrets, [
        "CLOUDFLARE_API_TOKEN",
        "CF_API_TOKEN",
      ]);
    } catch (err) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }

    if (!workerName || !accountId || !apiToken) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: "Cloudflare target requires workerName, accountId, and apiToken",
      };
    }

    const headers = { Authorization: `Bearer ${apiToken}`, Accept: "application/json" };

    // 1. Poll Workers Builds API for commit hash match
    try {
      const buildsRes = await fetchFn(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/builds/workers/${encodeURIComponent(workerName)}/builds?per_page=20`,
        { headers, signal: AbortSignal.timeout(10_000) },
      );
      if (buildsRes.ok) {
        const body = (await buildsRes.json()) as {
          result?: CloudflareBuild[] | { builds?: CloudflareBuild[] };
        };
        const builds = Array.isArray(body.result) ? body.result : body.result?.builds ?? [];
        const match = builds.find((b) =>
          matchesCommitSha(b.build_trigger_metadata?.commit_hash, commitSha),
        );
        if (match) {
          return {
            status: mapBuildStatus(match),
            url: publicUrl,
            providerRef: match.build_uuid ?? null,
          };
        }
      } else {
        await buildsRes.body?.cancel().catch(() => undefined);
      }

      // 2. Fallback to Workers Scripts Deployments API
      const depRes = await fetchFn(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
        { headers, signal: AbortSignal.timeout(10_000) },
      );
      if (!depRes.ok) {
        await depRes.body?.cancel().catch(() => undefined);
        return {
          status: "PENDING",
          url: publicUrl,
          providerRef: null,
          error: `cloudflare ${depRes.status}`,
        };
      }
      const depBody = (await depRes.json()) as {
        result?: { deployments?: CloudflareWorkerDeployment[]; items?: CloudflareWorkerDeployment[] };
      };
      const deployments = depBody.result?.deployments ?? depBody.result?.items ?? [];
      const shaMatch = deployments.find((d) => {
        const msg = d.annotations?.["workers/message"] ?? "";
        return msg.includes(commitSha.slice(0, 7)) || matchesCommitSha(d.annotations?.["workers/commit"], commitSha);
      });
      if (shaMatch) {
        return {
          status: "LIVE",
          url: publicUrl,
          providerRef: shaMatch.id ?? null,
        };
      }
      return { status: "PENDING", url: publicUrl, providerRef: null };
    } catch (err) {
      return {
        status: "PENDING",
        url: publicUrl,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }
  }
}

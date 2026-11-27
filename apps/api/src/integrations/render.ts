import type { DeployTargetConfig } from "@sdlc-ai/shared";
import type { DeployPollContext, DeployPollResult, DeployProvider } from "../ports.js";
import { matchesCommitSha, resolveConfigString, safeSecretError } from "./deploy-utils.js";

interface RenderDeploy {
  deploy?: { id: string; status: string; commit?: { id?: string } };
  id?: string;
  status?: string;
  commit?: { id?: string };
}

function mapStatus(status: string): DeployPollResult["status"] {
  switch (status) {
    case "live":
      return "LIVE";
    case "build_failed":
    case "update_failed":
    case "pre_deploy_failed":
    case "canceled":
    case "deactivated":
      return "FAILED";
    case "build_in_progress":
    case "update_in_progress":
    case "pre_deploy_in_progress":
      return "BUILDING";
    default:
      return "PENDING";
  }
}

export class RenderDeployProvider implements DeployProvider {
  readonly id = "render" as const;

  async triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    context: DeployPollContext,
  ): Promise<DeployPollResult> {
    const fetchFn = context.fetch ?? fetch;
    const publicUrl = target.config.url ?? target.config.publicUrl ?? null;

    let serviceId: string | null;
    let apiKey: string | null;
    try {
      serviceId = resolveConfigString(target.config, "serviceId", context.secrets);
      apiKey = resolveConfigString(target.config, "apiKey", context.secrets, ["RENDER_API_KEY"]);
    } catch (err) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }

    if (!serviceId || !apiKey) {
      return {
        status: "FAILED",
        url: publicUrl,
        providerRef: null,
        error: "Render target requires serviceId and RENDER_API_KEY",
      };
    }

    try {
      const res = await fetchFn(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys?limit=20`,
        {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { status: "PENDING", url: publicUrl, providerRef: null, error: `render ${res.status}` };
      }
      const raw: unknown = await res.json();
      if (!Array.isArray(raw)) {
        return { status: "PENDING", url: publicUrl, providerRef: null, error: "Unexpected Render API response" };
      }
      const body = raw as RenderDeploy[];
      const match = body
        .map((d) => d.deploy ?? d)
        .find((d) => matchesCommitSha(d.commit?.id, commitSha));
      if (!match) {
        return { status: "PENDING", url: publicUrl, providerRef: null };
      }
      return {
        status: mapStatus(match.status ?? ""),
        url: publicUrl,
        providerRef: match.id ?? null,
      };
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

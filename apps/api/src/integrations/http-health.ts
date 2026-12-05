import type { DeployTargetConfig } from "@sdlc-ai/shared";
import type { DeployPollContext, DeployPollResult, DeployProvider } from "../ports.js";
import { assertSafeOutboundUrl } from "../security/outbound-url.js";
import { matchesCommitSha, resolveConfigString, safeSecretError } from "./deploy-utils.js";

const REQUEST_TIMEOUT_MS = 10_000;

function readJsonPath(obj: unknown, dotPath: string): unknown {
  let curr: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (curr === null || typeof curr !== "object" || Array.isArray(curr)) return undefined;
    if (!Object.hasOwn(curr, part)) return undefined;
    curr = (curr as Record<string, unknown>)[part];
  }
  return curr;
}

function validateHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export class HttpHealthDeployProvider implements DeployProvider {
  readonly id = "http-health" as const;

  async triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    context: DeployPollContext,
  ): Promise<DeployPollResult> {
    const fetchFn = context.fetch ?? fetch;

    let healthUrl: string | null;
    try {
      healthUrl =
        resolveConfigString(target.config, "healthUrl", context.secrets) ??
        resolveConfigString(target.config, "url", context.secrets);
    } catch (err) {
      return {
        status: "FAILED",
        url: null,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }

    if (!healthUrl) {
      return {
        status: "FAILED",
        url: null,
        providerRef: null,
        error: "http-health deploy target requires healthUrl",
      };
    }

    const httpUrl = validateHttpUrl(healthUrl);
    if (!httpUrl) {
      return {
        status: "FAILED",
        url: null,
        providerRef: null,
        error: "http-health deploy target healthUrl must be a valid http or https URL",
      };
    }

    let validatedUrl: string;
    try {
      validatedUrl = (await assertSafeOutboundUrl(httpUrl)).toString();
    } catch (err) {
      return {
        status: "FAILED",
        url: null,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }

    const shaHeader = target.config.shaHeader?.trim() || null;
    const shaJsonPath = target.config.shaJsonPath?.trim() || null;

    try {
      const res = await fetchFn(validatedUrl, {
        method: "GET",
        headers: { Accept: "application/json, text/plain, */*" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return {
          status: "BUILDING",
          url: validatedUrl,
          providerRef: null,
          error: `Health check returned HTTP ${res.status}`,
        };
      }

      if (shaHeader) {
        const actual = res.headers.get(shaHeader);
        if (!matchesCommitSha(actual, commitSha)) {
          await res.body?.cancel().catch(() => undefined);
          return {
            status: "BUILDING",
            url: validatedUrl,
            providerRef: null,
            error: `Stale deploy: header "${shaHeader}" (${actual ?? "missing"}) does not match ${commitSha}`,
          };
        }
      }

      if (shaJsonPath) {
        let json: unknown;
        try {
          json = await res.json();
        } catch {
          return {
            status: "BUILDING",
            url: validatedUrl,
            providerRef: null,
            error: `Health endpoint did not return valid JSON for shaJsonPath "${shaJsonPath}"`,
          };
        }
        const val = readJsonPath(json, shaJsonPath);
        const strVal = typeof val === "string" ? val : null;
        if (!matchesCommitSha(strVal, commitSha)) {
          return {
            status: "BUILDING",
            url: validatedUrl,
            providerRef: null,
            error: `Stale deploy: JSON "${shaJsonPath}" (${strVal ?? "missing"}) does not match ${commitSha}`,
          };
        }
      } else {
        await res.body?.cancel().catch(() => undefined);
      }

      return {
        status: "LIVE",
        url: validatedUrl,
        providerRef: commitSha,
      };
    } catch (err) {
      return {
        status: "BUILDING",
        url: validatedUrl,
        providerRef: null,
        error: safeSecretError(err, context.secrets),
      };
    }
  }
}

import type { AvailableModelsResponse } from "@sdlc-ai/shared";
import type { Deps } from "../pipeline/deps.js";
import { resolveConfiguredLlmProvider, type DefaultLlmEnvKeys } from "../routes/internal.js";
import { assertSafeOutboundUrl, type OutboundDnsLookupFn } from "../security/outbound-url.js";
import {
  DEFAULT_OPENCODE_BASE_URL,
  DEFAULT_OPENCODE_GO_BASE_URL,
  listAvailableOpenCodeModels,
} from "./opencode-models.js";

/** `platformKeys` holds the platform fallback key, or nothing when the platform fallback is disabled. */
export async function resolveAvailableModelsForOrg(opts: {
  deps: Deps;
  orgId: string;
  projectId?: string;
  refresh?: boolean;
  platformKeys: Pick<DefaultLlmEnvKeys, "OPENCODE_API_KEY">;
  lookupFn?: OutboundDnsLookupFn;
}): Promise<AvailableModelsResponse> {
  const runtime = opts.projectId ? await opts.deps.registry.forProject(opts.orgId, opts.projectId) : null;
  const tenantSecrets = runtime
    ? runtime.secrets
    : await opts.deps.registry.loadOrgSecrets(opts.orgId).catch(() => ({}));
  const goResolved = resolveConfiguredLlmProvider(
    "opencode-go",
    runtime?.config ?? null,
    tenantSecrets,
    opts.platformKeys,
  );
  const zenResolved = resolveConfiguredLlmProvider(
    "opencode",
    runtime?.config ?? null,
    tenantSecrets,
    opts.platformKeys,
  );

  const goBaseUrl = goResolved?.baseUrl ?? runtime?.config.agent.providers["opencode-go"]?.baseUrl;
  const zenBaseUrl = zenResolved?.baseUrl ?? runtime?.config.agent.providers.opencode?.baseUrl;

  if (goBaseUrl && goBaseUrl !== DEFAULT_OPENCODE_GO_BASE_URL) {
    await assertSafeOutboundUrl(goBaseUrl, opts.lookupFn ? { lookupFn: opts.lookupFn } : undefined);
  }
  if (zenBaseUrl && zenBaseUrl !== DEFAULT_OPENCODE_BASE_URL) {
    await assertSafeOutboundUrl(zenBaseUrl, opts.lookupFn ? { lookupFn: opts.lookupFn } : undefined);
  }

  return listAvailableOpenCodeModels({
    fakes: opts.deps.registry.isFakes,
    goBaseUrl,
    zenBaseUrl,
    goApiKey: goResolved?.apiKey,
    zenApiKey: zenResolved?.apiKey,
    defaultModels: opts.deps.settings.defaultModels,
    refresh: opts.refresh,
    lookupFn: opts.lookupFn,
  });
}

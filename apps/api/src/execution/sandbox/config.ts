import { createHash } from "node:crypto";
import { extractSecretRefs, type ProjectConfigV3, type RepoSnapshotEntry } from "@sdlc-ai/shared";
import type { ProjectRow } from "../../db/schema.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";

export const FORBIDDEN_WORKER_SECRET_NAMES = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "RENDER_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CF_API_TOKEN",
  "OPENCODE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "AGNES_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "COHERE_API_KEY",
  "AZURE_OPENAI_API_KEY",
]);

export function extractProviderSecretNames(config: ProjectConfigV3): Set<string> {
  const out = new Set<string>();
  for (const provider of Object.values(config.agent.providers)) {
    if (!provider.apiKeySecret) continue;
    const trimmed = provider.apiKeySecret.trim();
    const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
    out.add(match?.[1] ?? trimmed);
  }
  for (const mcpServer of config.agent.mcpServers) {
    if (mcpServer.type !== "remote") continue;
    if (mcpServer.apiKeySecret) {
      const trimmed = mcpServer.apiKeySecret.trim();
      const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
      out.add(match?.[1] ?? trimmed);
    }
    for (const name of extractSecretRefs(mcpServer.headers)) {
      out.add(name);
    }
  }
  for (const target of config.deployTargets) {
    for (const val of Object.values(target.config)) {
      if (!val) continue;
      for (const name of extractSecretRefs(val)) {
        out.add(name);
      }
    }
  }
  return out;
}

/**
 * Extracts only non-forbidden decrypted secrets referenced by `config.runtime.sidecars`
 * so sandbox bootstrap specs never expose app, LLM, GitHub, or deploy credentials.
 */
export function buildSandboxSidecarSecrets(
  config: ProjectConfigV3,
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>(extractSecretRefs(config.runtime.sidecars));
  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

/**
 * Syncs live project agent models and provider overrides into a sandbox config snapshot
 * so changing project models/providers after task creation updates opencode serve config.
 */
export function mergeLiveAgentBootstrapConfig(
  baseConfig: ProjectConfigV3,
  runtime: Pick<ProjectRuntime, "models" | "config">,
): ProjectConfigV3 {
  return {
    ...baseConfig,
    agent: {
      ...baseConfig.agent,
      models: {
        developer: runtime.models.developer,
        fast: runtime.models.fast,
      },
      providers: {
        ...baseConfig.agent.providers,
        ...runtime.config.agent.providers,
      },
    },
  };
}

export function computeSandboxConfigHash(
  config: ProjectConfigV3,
  project: Pick<ProjectRow, "owner" | "repo" | "defaultBranch">,
  sidecarSecrets: Record<string, string>,
  repoSnapshot?: readonly RepoSnapshotEntry[],
): string {
  const sortedSecrets = Object.keys(sidecarSecrets)
    .sort()
    .map((k) => [k, sidecarSecrets[k]]);
  const sortedProviders = Object.entries(config.agent.providers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, v.baseUrl ?? null, v.apiKeySecret ?? null]);
  const payload = JSON.stringify({
    owner: project.owner,
    repo: project.repo,
    defaultBranch: project.defaultBranch,
    image: config.runtime.image,
    resources: config.runtime.resources,
    sidecars: config.runtime.sidecars,
    sidecarSecrets: sortedSecrets,
    previewEnabled: Boolean(config.preview?.enabled),
    agentModels: config.agent.models,
    agentProviders: sortedProviders,
    // Only a multi-repo set changes the hash: a single repo is already covered by owner/repo/defaultBranch
    // above, and leaving it out keeps the hash (and so warm sandbox reuse) unchanged for single-repo projects.
    ...(repoSnapshot && repoSnapshot.length > 1
      ? { repos: repoSnapshot.map((r) => [r.key, r.owner, r.repo, r.defaultBranch]) }
      : {}),
  });
  return createHash("sha256").update(payload).digest("hex");
}

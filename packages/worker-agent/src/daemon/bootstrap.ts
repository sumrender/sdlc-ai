import {
  SandboxBootstrapSpecSchema,
  type ProjectConfigV3,
  type SandboxBootstrapSpec,
} from "@sdlc-ai/shared";
import { z } from "zod";
import { consumeCredentialEnv } from "../child-env.js";
import { OpenCodeServerManager } from "../harness/opencode-server.js";
import type { HarnessMcpServerEntry, HarnessProviderEntry } from "../harness/types.js";
import type { LocalProxy } from "../local-proxy.js";
import { sleep } from "../utils.js";

const BOOTSTRAP_MAX_ATTEMPTS = 6;

const DaemonEnvSchema = z.object({
  SDLC_SANDBOX_ID: z.string().min(1),
  SDLC_SANDBOX_SPEC_URL: z
    .string()
    .url()
    .refine((val) => {
      const p = new URL(val).protocol;
      return p === "http:" || p === "https:";
    }, "SDLC_SANDBOX_SPEC_URL must be http or https"),
  SDLC_SANDBOX_TOKEN: z.string().min(1),
  SDLC_WORKSPACE_DIR: z.string().min(1).default("/workspace"),
});
export type DaemonEnv = z.infer<typeof DaemonEnvSchema>;

/**
 * Validates the daemon environment. The sandbox token is read once and then
 * removed from the environment (and the bootstrap-provided token file is
 * deleted) so it only exists in daemon memory: nothing spawned from here on can
 * inherit or read it.
 */
export function parseDaemonEnv(envInput: NodeJS.ProcessEnv): z.SafeParseReturnType<unknown, DaemonEnv> {
  const sandboxToken = consumeCredentialEnv(envInput, "SDLC_SANDBOX_TOKEN");
  return DaemonEnvSchema.safeParse({
    SDLC_SANDBOX_ID: envInput.SDLC_SANDBOX_ID,
    SDLC_SANDBOX_SPEC_URL: envInput.SDLC_SANDBOX_SPEC_URL,
    SDLC_SANDBOX_TOKEN: sandboxToken,
    SDLC_WORKSPACE_DIR: envInput.SDLC_WORKSPACE_DIR || "/workspace",
  });
}

export async function fetchBootstrapSpec(
  specUrl: string,
  sandboxToken: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<SandboxBootstrapSpec> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= BOOTSTRAP_MAX_ATTEMPTS; attempt += 1) {
    let response: Response | null = null;
    try {
      response = await fetchImpl(specUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${sandboxToken}`,
          Accept: "application/json",
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    signal.throwIfAborted();
    if (response) {
      if (response.ok) {
        const raw: unknown = await response.json();
        return SandboxBootstrapSpecSchema.parse(raw);
      }
      const body = await response.text().catch(() => "");
      const error = new Error(
        `Failed to fetch SandboxBootstrapSpec (${response.status}): ${body.slice(0, 500)}`,
      );
      if (response.status < 500) throw error;
      lastError = error;
    }

    if (attempt < BOOTSTRAP_MAX_ATTEMPTS) {
      await sleep(500 * 2 ** (attempt - 1), signal);
      signal.throwIfAborted();
    }
  }
  throw lastError ?? new Error("Failed to fetch SandboxBootstrapSpec");
}

function buildConfigProviders(config: ProjectConfigV3): Record<string, HarnessProviderEntry> {
  const providers: Record<string, HarnessProviderEntry> = {};
  for (const [id, entry] of Object.entries(config.agent.providers)) {
    providers[id] = {
      baseUrl: entry.baseUrl,
      apiKeySecret: entry.apiKeySecret,
    };
  }
  return providers;
}

function buildRemoteConfigMcpServers(config: ProjectConfigV3): HarnessMcpServerEntry[] {
  const servers: HarnessMcpServerEntry[] = [];
  for (const srv of config.agent.mcpServers) {
    if (srv.type === "remote") {
      servers.push({
        type: "remote",
        id: srv.id,
        name: srv.name,
        timeoutMs: srv.timeoutMs,
      });
    }
  }
  return servers;
}

/** Builds the (not yet started) `opencode serve` supervisor, routed through the started local proxy. */
export function createOpenCodeManager(
  bootstrap: SandboxBootstrapSpec,
  localProxy: LocalProxy,
  fetchImpl: typeof globalThis.fetch,
): OpenCodeServerManager {
  const { config } = bootstrap;
  return new OpenCodeServerManager({
    configSpec: {
      models: [config.agent.models.developer, config.agent.models.fast],
      llmProxyUrl: localProxy.llmBaseUrl,
      localApiKey: localProxy.localApiKey,
      providers: buildConfigProviders(config),
      mcpProxyUrl: bootstrap.mcpProxyUrl ? localProxy.mcpBaseUrl : undefined,
      mcpServers: buildRemoteConfigMcpServers(config),
    },
    fetchImpl,
  });
}

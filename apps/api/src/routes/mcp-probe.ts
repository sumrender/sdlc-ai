import { McpServerTestResultSchema, type McpServerTestResult, type ProjectConfigV3 } from "@sdlc-ai/shared";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { probeMcpServer, resolveConfiguredMcpServer } from "./mcp-proxy.js";

export type RemoteMcpServerConfig = Extract<ProjectConfigV3["agent"]["mcpServers"][number], { type: "remote" }>;

export interface McpServerProbeTarget {
  serverId: string;
  server: RemoteMcpServerConfig;
  runtime: Pick<ProjectRuntime, "config" | "secrets">;
}

/**
 * Port for the "test connection" action on a configured remote MCP server. Thrown errors are
 * reported to the caller as `{ ok: false, error }` by the route.
 */
export type McpServerProbe = (target: McpServerProbeTarget) => Promise<McpServerTestResult>;

/** Resolves the server's URL/headers from project config + secrets and performs a live MCP handshake. */
export const liveMcpServerProbe: McpServerProbe = async ({ serverId, runtime }) => {
  const resolved = resolveConfiguredMcpServer(serverId, runtime.config, runtime.secrets);
  if (!resolved) {
    return McpServerTestResultSchema.parse({ ok: false, error: `MCP server "${serverId}" could not be resolved` });
  }
  return probeMcpServer(resolved);
};

/** Deterministic probe for `SDLC_FAKES` mode: never touches the network. */
export const fakeMcpServerProbe: McpServerProbe = async ({ server }) => ({
  ok: true,
  serverName: server.name ?? server.id,
  protocolVersion: "2025-03-26",
  toolCount: 2,
  toolNames: ["fake_get_issue", "fake_get_design"],
  latencyMs: 5,
  error: null,
});

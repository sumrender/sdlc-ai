import { useMutation } from "@tanstack/react-query";
import type { McpServerTestResult } from "@sdlc-ai/shared";
import { useApi } from "./api-context";

/**
 * Probes one configured remote MCP server of a project. Never rejects: a
 * request failure resolves to a failed `McpServerTestResult` carrying the
 * error message, so the card can render it like any other failed probe.
 * Nothing is cached or invalidated.
 */
export function useTestProjectMcpServer(projectId: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: async (serverId: string): Promise<McpServerTestResult> => {
      try {
        return await client.testProjectMcpServer(projectId, serverId);
      } catch (err) {
        return {
          ok: false,
          serverName: null,
          protocolVersion: null,
          toolCount: 0,
          toolNames: [],
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}

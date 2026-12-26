import { buildMcpClientSnippets } from "@sdlc-ai/shared";

/** Every client snippet the Try MCP section shows, keyed by where it is pasted. */
export function buildSiteSnippets(mcpUrl: string) {
  const shared = buildMcpClientSnippets(mcpUrl);
  return {
    claudeCli: shared.oauthClaudeCli,
    claudeJson: shared.oauthClaudeJson,
    // The shared builder doesn't cover Codex or the OpenCode auth command.
    codexCli: `codex mcp add sdlc-ai --url "${mcpUrl}"`,
    codexToml: `[mcp_servers.sdlc-ai]\nurl = "${mcpUrl}"`,
    // Grok Build and generic clients take the same `mcpServers` HTTP block as Claude.
    grokJson: shared.oauthClaudeJson,
    opencodeJson: shared.oauthOpencodeJson,
    opencodeAuthCli: "opencode mcp auth sdlc-ai",
    genericJson: shared.oauthClaudeJson,
  };
}

export type SiteSnippets = ReturnType<typeof buildSiteSnippets>;

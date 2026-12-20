import type { McpTokenRole } from "./api";

export interface McpRoleMetadata {
  label: string;
  summary: string;
  badgeVariant: "secondary" | "info" | "warning";
}

export const MCP_ROLE_METADATA: Record<McpTokenRole, McpRoleMetadata> = {
  read: {
    label: "Read",
    summary: "Inspect projects, config schema, tasks, status, previews, logs, artifacts, and E2E runs.",
    badgeVariant: "secondary",
  },
  write: {
    label: "Write",
    summary: "Read access + create/start/pause/resume/steer/retry/delete tasks, manage previews & E2E runs.",
    badgeVariant: "info",
  },
  admin: {
    label: "Admin",
    summary: "Write access + register/update/archive/restore/delete projects (requires All projects scope for register_project).",
    badgeVariant: "warning",
  },
};

export interface McpClientSnippets {
  oauthClaudeCli: string;
  oauthClaudeJson: string;
  oauthCursorJson: string;
  oauthOpencodeJson: string;
  claudeCli: string;
  claudeJson: string;
  cursorJson: string;
  opencodeJson: string;
  genericCurl: string;
}

export function buildMcpClientSnippets(mcpUrl: string, rawToken?: string | null): McpClientSnippets {
  const oauthClaudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}"`;
  const oauthClaudeJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const oauthCursorJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const oauthOpencodeJson = JSON.stringify(
    {
      mcp: {
        "sdlc-ai": {
          type: "remote",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  const tokenValue = rawToken && rawToken.length > 0 ? rawToken : "<YOUR_MCP_TOKEN>";
  const claudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}" \\\n  --header "Authorization: Bearer ${tokenValue}"`;
  const claudeJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const opencodeJson = JSON.stringify(
    {
      mcp: {
        "sdlc-ai": {
          type: "remote",
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const initializePayload = JSON.stringify(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: {
          name: "curl",
          version: "1.0",
        },
      },
    },
    null,
    2,
  );
  const genericCurl = [
    `curl -sS -X POST "${mcpUrl}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Accept: application/json, text/event-stream" \\`,
    `  -H "Authorization: Bearer ${tokenValue}" \\`,
    `  -d '${initializePayload}'`,
  ].join("\n");

  return {
    oauthClaudeCli,
    oauthClaudeJson,
    oauthCursorJson,
    oauthOpencodeJson,
    claudeCli,
    claudeJson,
    cursorJson,
    opencodeJson,
    genericCurl,
  };
}

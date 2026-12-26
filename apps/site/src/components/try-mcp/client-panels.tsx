import type { ReactNode } from "react";
import { Info } from "lucide-react";
import type { SiteSnippets } from "../../lib/site-snippets";
import { CopyButton } from "../ui/CopyButton";
import type { TabDefinition } from "../ui/TabList";
import { DarkCodePanel } from "./DarkCodePanel";

export type ClientTabId = "claude" | "codex" | "grok" | "opencode" | "other";

export const CLIENT_TABS: readonly TabDefinition<ClientTabId>[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "opencode", label: "OpenCode" },
  { id: "other", label: "Other" },
];

export interface ClientPanelProps {
  mcpUrl: string;
  snippets: SiteSnippets;
}

function ClientPanel({
  id,
  title,
  description,
  children,
}: {
  id: ClientTabId;
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      id={`try-mcp-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`try-mcp-tab-${id}`}
      className="flex flex-col gap-4"
    >
      <div>
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

function ClaudePanel({ snippets, mcpUrl }: ClientPanelProps) {
  return (
    <ClientPanel
      id="claude"
      title="Claude Code &amp; Claude Desktop"
      description={
        <>
          Add SDLC-AI with one CLI command or in <code className="font-mono">.mcp.json</code>. Claude Code
          discovers our OAuth 2.1 endpoints automatically and opens your browser to sign in.
        </>
      }
    >
      <div className="grid gap-3 lg:grid-cols-2">
        <DarkCodePanel label="Claude Code CLI" value={snippets.claudeCli} showTerminalIcon />
        <DarkCodePanel label=".mcp.json" value={snippets.claudeJson} />
      </div>
      <div className="flex items-start gap-2 rounded-xl border border-border bg-secondary/45 px-3.5 py-2.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand" aria-hidden />
        <span>
          Using Claude Desktop or claude.ai? Open{" "}
          <strong className="font-medium text-foreground">Settings &rarr; Connectors</strong> and paste{" "}
          <code className="break-all rounded bg-card px-1.5 py-0.5 font-mono text-foreground">{mcpUrl}</code> as a
          custom remote MCP server.
        </span>
      </div>
    </ClientPanel>
  );
}

function CodexPanel({ snippets }: ClientPanelProps) {
  return (
    <ClientPanel
      id="codex"
      title="OpenAI Codex CLI &amp; IDE"
      description={
        <>
          Register via the Codex CLI or add a section to{" "}
          <code className="font-mono">~/.codex/config.toml</code>. Codex handles OAuth 2.1 + PKCE
          automatically on connect.
        </>
      }
    >
      <div className="grid gap-3 lg:grid-cols-2">
        <DarkCodePanel label="Codex CLI" value={snippets.codexCli} showTerminalIcon />
        <DarkCodePanel label="~/.codex/config.toml" value={snippets.codexToml} />
      </div>
    </ClientPanel>
  );
}

function GrokPanel({ snippets }: ClientPanelProps) {
  return (
    <ClientPanel
      id="grok"
      title="Grok Build"
      description={
        <>
          Add SDLC-AI as a Streamable HTTP MCP server in Grok Build using the{" "}
          <code className="font-mono">mcpServers</code> block below. Authentication resolves via{" "}
          <code className="font-mono">/.well-known/oauth-protected-resource</code>.
        </>
      }
    >
      <DarkCodePanel label="Grok Build MCP Config" value={snippets.grokJson} />
    </ClientPanel>
  );
}

function OpencodePanel({ snippets }: ClientPanelProps) {
  return (
    <ClientPanel
      id="opencode"
      title="OpenCode"
      description={
        <>
          Declare SDLC-AI under <code className="font-mono">mcp</code> in{" "}
          <code className="font-mono">opencode.json</code>, then authenticate in the browser with the
          OpenCode CLI.
        </>
      }
    >
      <div className="grid gap-3 lg:grid-cols-2">
        <DarkCodePanel label="opencode.json" value={snippets.opencodeJson} />
        <DarkCodePanel label="Authenticate" value={snippets.opencodeAuthCli} showTerminalIcon />
      </div>
    </ClientPanel>
  );
}

/** One connection setting: the value on display and, when it differs, the value copied. */
function SettingCard({ label, value, copyValue = value }: { label: string; value: string; copyValue?: string }) {
  return (
    <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-secondary/40 p-3">
      <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <code className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">{value}</code>
        <div className="shrink-0">
          <CopyButton value={copyValue} label="Copy" />
        </div>
      </div>
    </div>
  );
}

function OtherPanel({ snippets, mcpUrl }: ClientPanelProps) {
  return (
    <ClientPanel
      id="other"
      title="Any Compatible MCP Client"
      description="Paste these values into Cursor, Windsurf, VS Code, or any client supporting MCP Streamable HTTP + OAuth 2.1 Dynamic Client Registration."
    >
      <div className="grid min-w-0 gap-3 sm:grid-cols-3">
        <SettingCard label="Server URL" value={mcpUrl} />
        <SettingCard label="Transport" value="Streamable HTTP" />
        <SettingCard
          label="Authentication"
          value="OAuth 2.1 + PKCE (auto-discovered)"
          copyValue="OAuth 2.1 + PKCE (/.well-known/oauth-protected-resource)"
        />
      </div>

      <DarkCodePanel label="Generic mcpServers JSON" value={snippets.genericJson} />
    </ClientPanel>
  );
}

export const CLIENT_PANELS: Readonly<Record<ClientTabId, (props: ClientPanelProps) => ReactNode>> = {
  claude: ClaudePanel,
  codex: CodexPanel,
  grok: GrokPanel,
  opencode: OpencodePanel,
  other: OtherPanel,
};

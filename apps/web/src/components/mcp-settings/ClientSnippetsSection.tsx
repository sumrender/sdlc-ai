import { useState, type ReactNode } from "react";
import { Terminal } from "lucide-react";
import { buildMcpClientSnippets } from "@sdlc-ai/shared";
import { CopyButton } from "~/components/CopyButton";
import { Section } from "~/components/Section";
import { cn } from "~/lib/utils";
import { AuthModeToggle, type McpAuthSnippetMode } from "./AuthModeToggle";

type ClientSnippetTab = "claude-code" | "cursor" | "opencode" | "generic";

const TABS: ReadonlyArray<readonly [ClientSnippetTab, string]> = [
  ["claude-code", "Claude Code"],
  ["cursor", "Cursor"],
  ["opencode", "OpenCode"],
  ["generic", "Generic HTTP"],
];

function SnippetBlock({ heading, value }: { heading: ReactNode; value: string }) {
  return (
    <div className="min-w-0 max-w-full">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        {heading}
        <CopyButton value={value} />
      </div>
      <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
        {value}
      </pre>
    </div>
  );
}

export function ClientSnippetsSection({
  mcpUrl,
  rawToken,
  authMode,
  onAuthModeChange,
}: {
  mcpUrl: string;
  /** Freshly created raw token to pre-fill Bearer snippets, if any. */
  rawToken: string | null;
  authMode: McpAuthSnippetMode;
  onAuthModeChange: (mode: McpAuthSnippetMode) => void;
}) {
  const [activeTab, setActiveTab] = useState<ClientSnippetTab>("claude-code");
  const snippets = buildMcpClientSnippets(mcpUrl, rawToken);
  const oauth = authMode === "oauth";

  return (
    <Section
      title="Client Setup Snippets"
      aside={
        <div className="flex flex-wrap items-center gap-2">
          <AuthModeToggle mode={authMode} onChange={onAuthModeChange} />
          <div role="tablist" aria-label="MCP client setup snippets" className="flex flex-wrap items-center gap-1">
            {TABS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                onClick={() => setActiveTab(id)}
                className={cn(
                  "whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  activeTab === id
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      }
    >
      {activeTab === "claude-code" && (
        <div className="flex min-w-0 max-w-full flex-col gap-4">
          <SnippetBlock
            heading={
              <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Terminal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                {oauth ? "CLI command (opens browser to sign in)" : "CLI command"}
              </p>
            }
            value={oauth ? snippets.oauthClaudeCli : snippets.claudeCli}
          />
          <SnippetBlock
            heading={
              <p className="text-xs font-medium text-foreground">
                Or add to <code className="font-mono">.mcp.json</code>
              </p>
            }
            value={oauth ? snippets.oauthClaudeJson : snippets.claudeJson}
          />
        </div>
      )}

      {activeTab === "cursor" && (
        <SnippetBlock
          heading={
            <p className="text-xs font-medium text-foreground">
              Add to <code className="font-mono">.cursor/mcp.json</code> or{" "}
              <code className="font-mono">~/.cursor/mcp.json</code>
            </p>
          }
          value={oauth ? snippets.oauthCursorJson : snippets.cursorJson}
        />
      )}

      {activeTab === "opencode" && (
        <SnippetBlock
          heading={
            <p className="text-xs font-medium text-foreground">
              Add to <code className="font-mono">opencode.json</code>
            </p>
          }
          value={oauth ? snippets.oauthOpencodeJson : snippets.opencodeJson}
        />
      )}

      {activeTab === "generic" && (
        <div className="flex min-w-0 max-w-full flex-col gap-2.5">
          {oauth && (
            <p className="rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs text-muted-foreground">
              Generic HTTP curl snippets use a static Bearer token. For OAuth 2.1 + PKCE clients, configure the MCP
              endpoint URL above — clients auto-discover OAuth metadata at{" "}
              <code className="break-all rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">
                /.well-known/oauth-protected-resource
              </code>
              .
            </p>
          )}
          <SnippetBlock
            heading={<p className="text-xs font-medium text-foreground">Smoke test with curl (MCP initialize)</p>}
            value={snippets.genericCurl}
          />
        </div>
      )}
    </Section>
  );
}

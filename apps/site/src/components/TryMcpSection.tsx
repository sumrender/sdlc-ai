import { useState, type KeyboardEvent } from "react";
import { CheckCircle2, Info, Plug, ShieldCheck, Terminal } from "lucide-react";
import { Badge } from "./ui/Badge";
import { CopyButton } from "./ui/CopyButton";
import { DEFAULT_MCP_URL, INBOUND_MCP_TOOLS } from "../data/site-content";
import { cn } from "../lib/utils";

type ClientTabId = "claude" | "codex" | "grok" | "opencode" | "other";

const CLIENT_TABS: ReadonlyArray<{ readonly id: ClientTabId; readonly label: string }> = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "opencode", label: "OpenCode" },
  { id: "other", label: "Other" },
];

export interface TryMcpSectionProps {
  mcpUrl?: string;
}

function buildSnippets(mcpUrl: string) {
  const claudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}"`;
  const claudeJson = JSON.stringify(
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

  const codexCli = `codex mcp add sdlc-ai --url "${mcpUrl}"`;
  const codexToml = `[mcp_servers.sdlc-ai]\nurl = "${mcpUrl}"`;

  const grokJson = JSON.stringify(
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

  const opencodeJson = JSON.stringify(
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
  const opencodeAuthCli = "opencode mcp auth sdlc-ai";

  const genericJson = JSON.stringify(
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

  return {
    claudeCli,
    claudeJson,
    codexCli,
    codexToml,
    grokJson,
    opencodeJson,
    opencodeAuthCli,
    genericJson,
  };
}

export function TryMcpSection({ mcpUrl = DEFAULT_MCP_URL }: TryMcpSectionProps) {
  const [activeTab, setActiveTab] = useState<ClientTabId>("claude");
  const snippets = buildSnippets(mcpUrl);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const nextIdx =
      event.key === "ArrowRight" ? (idx + 1) % CLIENT_TABS.length : (idx - 1 + CLIENT_TABS.length) % CLIENT_TABS.length;
    const nextTab = CLIENT_TABS[nextIdx];
    if (nextTab) setActiveTab(nextTab.id);
  };

  return (
    <section id="try-mcp" className="border-t border-border bg-card py-14 sm:py-16">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
              Try for Free with Our MCP
            </h2>
            <Badge variant="success">Shipped · OAuth 2.1 + PKCE</Badge>
          </div>
          <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <Plug className="h-3.5 w-3.5 text-primary" aria-hidden />
            Streamable HTTP
          </span>
        </div>

        <p className="mt-2.5 max-w-[72ch] text-[15px] leading-relaxed text-muted-foreground">
          Connect Claude, Codex, Grok Build, OpenCode, or any MCP client directly to our hosted server. Sign in once in your
          browser via OAuth 2.1 + PKCE (auto-discovered via{" "}
          <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">
            /.well-known/oauth-protected-resource
          </code>
          ) to queue factory runs, launch ephemeral E2E stacks, and spin up live branch previews.
        </p>

        <div className="mt-7 overflow-hidden rounded-lg border border-border bg-background">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/40 px-4 py-3 sm:px-5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
              <span className="text-xs font-semibold text-foreground">MCP Endpoint</span>
              <code className="min-w-0 truncate rounded-md border border-border bg-card px-2.5 py-1 font-mono text-xs text-foreground">
                {mcpUrl}
              </code>
              <CopyButton value={mcpUrl} label="Copy URL" />
            </div>

            <div
              role="tablist"
              aria-label="MCP client setup instructions"
              className="flex flex-wrap items-center gap-1 rounded-md bg-secondary/70 p-0.5"
            >
              {CLIENT_TABS.map((tab, idx) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    id={`try-mcp-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`try-mcp-panel-${tab.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    className={cn(
                      "rounded px-2.5 py-1 text-xs font-medium transition-colors",
                      selected
                        ? "bg-card text-foreground shadow-sm ring-1 ring-border"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bg-card p-5 sm:p-6">
            {activeTab === "claude" && (
              <div
                id="try-mcp-panel-claude"
                role="tabpanel"
                aria-labelledby="try-mcp-tab-claude"
                className="grid gap-5 lg:grid-cols-2"
              >
                <div className="min-w-0 space-y-4">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden />
                        Claude Code CLI (opens browser for OAuth 2.1 sign-in)
                      </span>
                      <CopyButton value={snippets.claudeCli} label="Copy command" />
                    </div>
                    <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                      <code>{snippets.claudeCli}</code>
                    </pre>
                  </div>

                  <div className="flex items-start gap-2.5 rounded-md border border-border bg-secondary/25 p-3.5 text-xs text-muted-foreground">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                    <div className="min-w-0 space-y-1">
                      <p className="font-semibold text-foreground">Claude Desktop &amp; Claude.ai</p>
                      <p className="leading-relaxed">
                        Open <span className="font-medium text-foreground">Settings → Connectors → Add custom connector</span>{" "}
                        and paste <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">{mcpUrl}</code>{" "}
                        as a remote MCP server URL, then complete OAuth sign-in in your browser.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Project <code className="font-mono">.mcp.json</code>
                    </span>
                    <CopyButton value={snippets.claudeJson} label="Copy JSON" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.claudeJson}</code>
                  </pre>
                </div>
              </div>
            )}

            {activeTab === "codex" && (
              <div
                id="try-mcp-panel-codex"
                role="tabpanel"
                aria-labelledby="try-mcp-tab-codex"
                className="grid gap-5 lg:grid-cols-2"
              >
                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden />
                      Codex CLI command
                    </span>
                    <CopyButton value={snippets.codexCli} label="Copy command" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.codexCli}</code>
                  </pre>
                  <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                    Registers the remote Streamable HTTP MCP endpoint and triggers OAuth 2.1 + PKCE authorization on first use.
                  </p>
                </div>

                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Or add to <code className="font-mono">~/.codex/config.toml</code>
                    </span>
                    <CopyButton value={snippets.codexToml} label="Copy TOML" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.codexToml}</code>
                  </pre>
                </div>
              </div>
            )}

            {activeTab === "grok" && (
              <div
                id="try-mcp-panel-grok"
                role="tabpanel"
                aria-labelledby="try-mcp-tab-grok"
                className="grid gap-5 lg:grid-cols-2"
              >
                <div className="min-w-0 space-y-3">
                  <p className="text-xs font-semibold text-foreground">Streamable HTTP MCP setup in Grok Build</p>
                  <ol className="space-y-2 text-xs leading-relaxed text-muted-foreground">
                    <li className="flex items-start gap-2">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                      <span>
                        Add a new remote <strong className="text-foreground">Streamable HTTP</strong> MCP server named{" "}
                        <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">sdlc-ai</code>{" "}
                        with the <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">mcpServers</code>{" "}
                        config on the right.
                      </span>
                    </li>
                    <li className="flex items-start gap-2">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                      <span>
                        Grok Build discovers OAuth metadata automatically from{" "}
                        <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground">
                          /.well-known/oauth-protected-resource
                        </code>{" "}
                        and opens your browser to authorize via OAuth 2.1 + PKCE.
                      </span>
                    </li>
                  </ol>
                </div>

                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Grok Build <code className="font-mono">mcpServers</code> config
                    </span>
                    <CopyButton value={snippets.grokJson} label="Copy JSON" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.grokJson}</code>
                  </pre>
                </div>
              </div>
            )}

            {activeTab === "opencode" && (
              <div
                id="try-mcp-panel-opencode"
                role="tabpanel"
                aria-labelledby="try-mcp-tab-opencode"
                className="grid gap-5 lg:grid-cols-2"
              >
                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      1. Add to <code className="font-mono">opencode.json</code>
                    </span>
                    <CopyButton value={snippets.opencodeJson} label="Copy JSON" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.opencodeJson}</code>
                  </pre>
                </div>

                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden />
                      2. Authenticate via OAuth 2.1
                    </span>
                    <CopyButton value={snippets.opencodeAuthCli} label="Copy command" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.opencodeAuthCli}</code>
                  </pre>
                  <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                    Opens the browser consent screen so you can pick your workspace, role, and project scope.
                  </p>
                </div>
              </div>
            )}

            {activeTab === "other" && (
              <div
                id="try-mcp-panel-other"
                role="tabpanel"
                aria-labelledby="try-mcp-tab-other"
                className="grid gap-5 lg:grid-cols-2"
              >
                <div className="min-w-0 space-y-2.5">
                  <p className="text-xs font-semibold text-foreground">Generic MCP client values</p>
                  <div className="divide-y divide-border rounded-md border border-border bg-secondary/20 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <span className="block text-[11px] font-medium text-muted-foreground">Server URL</span>
                        <code className="break-all font-mono text-foreground">{mcpUrl}</code>
                      </div>
                      <CopyButton value={mcpUrl} label="Copy" />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <span className="block text-[11px] font-medium text-muted-foreground">Transport</span>
                        <code className="font-mono text-foreground">Streamable HTTP</code>
                      </div>
                      <CopyButton value="Streamable HTTP" label="Copy" />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <span className="block text-[11px] font-medium text-muted-foreground">Authentication</span>
                        <code className="break-all font-mono text-foreground">
                          OAuth 2.1 + PKCE (auto-discovered via /.well-known/oauth-protected-resource)
                        </code>
                      </div>
                      <CopyButton
                        value="OAuth 2.1 + PKCE (auto-discovered via /.well-known/oauth-protected-resource)"
                        label="Copy"
                      />
                    </div>
                  </div>
                </div>

                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Standard <code className="font-mono">mcpServers</code> JSON snippet
                    </span>
                    <CopyButton value={snippets.genericJson} label="Copy JSON" />
                  </div>
                  <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed text-foreground">
                    <code>{snippets.genericJson}</code>
                  </pre>
                </div>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-muted-foreground">Shipped tools:</span>
                {INBOUND_MCP_TOOLS.map((tool) => (
                  <code
                    key={tool}
                    className="rounded-md bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                  >
                    {tool}
                  </code>
                ))}
              </div>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" aria-hidden />
                Secrets &amp; merge approvals stay browser-only
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { Check, Copy, Info, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { buildMcpSetupPrompt } from "../../../../packages/shared/src/mcp-prompt";
import { DEFAULT_MCP_URL, INBOUND_MCP_TOOLS } from "../data/site-content";
import { nextTabIndex } from "../lib/tabs";
import { cn } from "../lib/utils";
import { Badge } from "./ui/Badge";
import { CopyButton } from "./ui/CopyButton";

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
  const claudeJson = JSON.stringify({ mcpServers: { "sdlc-ai": { type: "http", url: mcpUrl } } }, null, 2);
  const codexCli = `codex mcp add sdlc-ai --url "${mcpUrl}"`;
  const codexToml = `[mcp_servers.sdlc-ai]\nurl = "${mcpUrl}"`;
  const grokJson = JSON.stringify({ mcpServers: { "sdlc-ai": { type: "http", url: mcpUrl } } }, null, 2);
  const opencodeJson = JSON.stringify({ mcp: { "sdlc-ai": { type: "remote", url: mcpUrl } } }, null, 2);
  const opencodeAuthCli = "opencode mcp auth sdlc-ai";
  const genericJson = JSON.stringify({ mcpServers: { "sdlc-ai": { type: "http", url: mcpUrl } } }, null, 2);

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

function DarkCodePanel({
  label,
  value,
  showTerminalIcon,
}: {
  label: string;
  value: string;
  showTerminalIcon?: boolean;
}) {
  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-white/10 bg-console text-stone-100">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3.5 py-2">
        <span className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-stone-400">
          {showTerminalIcon && <Terminal className="h-3.5 w-3.5 text-orange-400" aria-hidden />}
          {label}
        </span>
        <CopyButton value={value} label="Copy" tone="dark" />
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-stone-100">
        <code>{value}</code>
      </pre>
    </div>
  );
}

export function TryMcpSection({ mcpUrl = DEFAULT_MCP_URL }: TryMcpSectionProps) {
  const [activeTab, setActiveTab] = useState<ClientTabId>("claude");
  const [promptCopyStatus, setPromptCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const snippets = buildSnippets(mcpUrl);
  const setupPrompt = useMemo(() => buildMcpSetupPrompt({ mcpUrl, authMode: "oauth" }), [mcpUrl]);

  useEffect(() => {
    if (promptCopyStatus === "idle") return;
    const id = window.setTimeout(() => setPromptCopyStatus("idle"), 2000);
    return () => window.clearTimeout(id);
  }, [promptCopyStatus]);

  const handleCopySetupPrompt = async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setPromptCopyStatus("failed");
        return;
      }
      await navigator.clipboard.writeText(setupPrompt);
      setPromptCopyStatus("copied");
    } catch {
      setPromptCopyStatus("failed");
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const nextIdx = nextTabIndex(event.key, idx, CLIENT_TABS.length);
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = CLIENT_TABS[nextIdx];
    if (!nextTab) return;
    setActiveTab(nextTab.id);
    // Roving tabindex: focus has to follow the selection.
    document.getElementById(`try-mcp-tab-${nextTab.id}`)?.focus();
  };

  return (
    <section id="try-mcp" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail bp-divider bp-crosshairs px-4 py-14 sm:px-10 sm:py-16">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 className="text-balance text-2xl font-medium tracking-[-0.03em] leading-[1.14] text-foreground sm:text-4xl">
              Try for free with our MCP.
            </h2>
            <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-muted-foreground">
              Connect Claude, Codex, Grok Build, OpenCode, or any compatible client directly to our hosted server. OAuth
              2.1 + PKCE auto-discovers via{" "}
              <code className="break-all rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-foreground">
                /.well-known/oauth-protected-resource
              </code>{" "}
              so you sign in once in the browser—zero API keys to copy.
            </p>
          </div>
          <Badge variant="success" className="font-mono text-[11px]">
            OAuth 2.1 + PKCE · Streamable HTTP
          </Badge>
        </div>

        <div className="bp-bezel-outer mt-8">
          <div className="bp-bezel-inner overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/50 px-4 py-3 sm:px-5">
              <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-2">
                <span className="shrink-0 text-xs font-semibold text-foreground">Endpoint</span>
                <code className="min-w-0 max-w-full truncate rounded-md border border-border bg-card px-2.5 py-1 font-mono text-xs text-foreground">
                  {mcpUrl}
                </code>
                <CopyButton value={mcpUrl} label="Copy URL" />
              </div>

              <div
                role="tablist"
                aria-label="MCP client setup options"
                className="flex flex-wrap items-center gap-1 rounded-lg bg-secondary p-0.5"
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
                        "whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium transition-colors",
                        selected ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="border-b border-border bg-secondary/25 px-5 py-4 sm:px-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Sparkles className="h-3.5 w-3.5 text-brand" aria-hidden />
                    <span>Setup with one prompt</span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Paste this prompt into Claude Code, Cursor, Codex, or OpenCode to connect SDLC-AI with full product
                    context and an explicit local-dependency audit (databases, caches, sidecars &amp; migrations).
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="try-mcp-copy-setup-prompt-btn"
                  onClick={() => void handleCopySetupPrompt()}
                  className={cn(
                    "inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-left text-xs font-medium shadow-sm transition-colors sm:shrink-0 sm:whitespace-nowrap",
                    promptCopyStatus === "copied"
                      ? "bg-emerald-600 text-white"
                      : promptCopyStatus === "failed"
                        ? "bg-red-600 text-white"
                        : "bg-primary text-primary-foreground hover:bg-primary/90",
                  )}
                >
                  {promptCopyStatus === "copied" ? (
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  )}
                  <span>
                    {promptCopyStatus === "copied"
                      ? "Prompt Copied"
                      : promptCopyStatus === "failed"
                        ? "Copy failed"
                        : "Copy Prompt to Setup MCP in Your Agent"}
                  </span>
                  {promptCopyStatus === "idle" && <Copy className="h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden />}
                </button>
                <span className="sr-only" role="status" aria-live="polite">
                  {promptCopyStatus === "copied"
                    ? "Setup prompt copied to clipboard"
                    : promptCopyStatus === "failed"
                      ? "Copy failed"
                      : ""}
                </span>
              </div>
              <details className="mt-2.5 text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                  Preview agent setup prompt
                </summary>
                <pre
                  data-testid="try-mcp-setup-prompt-preview"
                  className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-white/10 bg-console p-3.5 font-mono text-[11px] leading-relaxed text-stone-100"
                >
                  {setupPrompt}
                </pre>
              </details>
            </div>

            <div className="p-5 sm:p-6">
              {activeTab === "claude" && (
                <div
                  id="try-mcp-panel-claude"
                  role="tabpanel"
                  aria-labelledby="try-mcp-tab-claude"
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">Claude Code &amp; Claude Desktop</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      Add SDLC-AI with one CLI command or in <code className="font-mono">.mcp.json</code>. Claude Code
                      discovers our OAuth 2.1 endpoints automatically and opens your browser to sign in.
                    </p>
                  </div>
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
                </div>
              )}

              {activeTab === "codex" && (
                <div
                  id="try-mcp-panel-codex"
                  role="tabpanel"
                  aria-labelledby="try-mcp-tab-codex"
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">OpenAI Codex CLI &amp; IDE</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      Register via the Codex CLI or add a section to{" "}
                      <code className="font-mono">~/.codex/config.toml</code>. Codex handles OAuth 2.1 + PKCE
                      automatically on connect.
                    </p>
                  </div>
                  <div className="grid gap-3 lg:grid-cols-2">
                    <DarkCodePanel label="Codex CLI" value={snippets.codexCli} showTerminalIcon />
                    <DarkCodePanel label="~/.codex/config.toml" value={snippets.codexToml} />
                  </div>
                </div>
              )}

              {activeTab === "grok" && (
                <div
                  id="try-mcp-panel-grok"
                  role="tabpanel"
                  aria-labelledby="try-mcp-tab-grok"
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">Grok Build</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      Add SDLC-AI as a Streamable HTTP MCP server in Grok Build using the{" "}
                      <code className="font-mono">mcpServers</code> block below. Authentication resolves via{" "}
                      <code className="font-mono">/.well-known/oauth-protected-resource</code>.
                    </p>
                  </div>
                  <DarkCodePanel label="Grok Build MCP Config" value={snippets.grokJson} />
                </div>
              )}

              {activeTab === "opencode" && (
                <div
                  id="try-mcp-panel-opencode"
                  role="tabpanel"
                  aria-labelledby="try-mcp-tab-opencode"
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">OpenCode</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      Declare SDLC-AI under <code className="font-mono">mcp</code> in{" "}
                      <code className="font-mono">opencode.json</code>, then authenticate in the browser with the
                      OpenCode CLI.
                    </p>
                  </div>
                  <div className="grid gap-3 lg:grid-cols-2">
                    <DarkCodePanel label="opencode.json" value={snippets.opencodeJson} />
                    <DarkCodePanel label="Authenticate" value={snippets.opencodeAuthCli} showTerminalIcon />
                  </div>
                </div>
              )}

              {activeTab === "other" && (
                <div
                  id="try-mcp-panel-other"
                  role="tabpanel"
                  aria-labelledby="try-mcp-tab-other"
                  className="flex flex-col gap-4"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">Any Compatible MCP Client</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      Paste these values into Cursor, Windsurf, VS Code, or any client supporting MCP Streamable HTTP +
                      OAuth 2.1 Dynamic Client Registration.
                    </p>
                  </div>

                  <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                    <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-secondary/40 p-3">
                      <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                        Server URL
                      </span>
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                          {mcpUrl}
                        </code>
                        <div className="shrink-0">
                          <CopyButton value={mcpUrl} label="Copy" />
                        </div>
                      </div>
                    </div>

                    <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-secondary/40 p-3">
                      <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                        Transport
                      </span>
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                          Streamable HTTP
                        </code>
                        <div className="shrink-0">
                          <CopyButton value="Streamable HTTP" label="Copy" />
                        </div>
                      </div>
                    </div>

                    <div className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-border bg-secondary/40 p-3">
                      <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                        Authentication
                      </span>
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <code className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                          OAuth 2.1 + PKCE (auto-discovered)
                        </code>
                        <div className="shrink-0">
                          <CopyButton value="OAuth 2.1 + PKCE (/.well-known/oauth-protected-resource)" label="Copy" />
                        </div>
                      </div>
                    </div>
                  </div>

                  <DarkCodePanel label="Generic mcpServers JSON" value={snippets.genericJson} />
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-secondary/45 px-4 py-3 sm:px-5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-semibold text-foreground">Core tools (+31 more)</span>
                {INBOUND_MCP_TOOLS.map((tool) => (
                  <code
                    key={tool}
                    className="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    {tool}
                  </code>
                ))}
              </div>
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                <span>Secrets &amp; PR merges stay browser-gated</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

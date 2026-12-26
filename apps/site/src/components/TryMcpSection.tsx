import { useState } from "react";
import { DEFAULT_MCP_URL } from "../data/site-content";
import { buildSiteSnippets } from "../lib/site-snippets";
import { CLIENT_PANELS, CLIENT_TABS, type ClientTabId } from "./try-mcp/client-panels";
import { CoreToolsFooter } from "./try-mcp/CoreToolsFooter";
import { SetupPromptBar } from "./try-mcp/SetupPromptBar";
import { Badge } from "./ui/Badge";
import { CopyButton } from "./ui/CopyButton";
import { TabList } from "./ui/TabList";

export interface TryMcpSectionProps {
  mcpUrl?: string;
}

export function TryMcpSection({ mcpUrl = DEFAULT_MCP_URL }: TryMcpSectionProps) {
  const [activeTab, setActiveTab] = useState<ClientTabId>("claude");
  const ActivePanel = CLIENT_PANELS[activeTab];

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

              <TabList
                tabs={CLIENT_TABS}
                activeTab={activeTab}
                onSelect={setActiveTab}
                idPrefix="try-mcp"
                label="MCP client setup options"
                className="flex flex-wrap items-center gap-1 rounded-lg bg-secondary p-0.5"
              />
            </div>

            <SetupPromptBar mcpUrl={mcpUrl} />

            <div className="p-5 sm:p-6">
              <ActivePanel mcpUrl={mcpUrl} snippets={buildSiteSnippets(mcpUrl)} />
            </div>

            <CoreToolsFooter />
          </div>
        </div>
      </div>
    </section>
  );
}

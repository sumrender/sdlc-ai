import { ArrowRight, KeyRound, ShieldCheck, Workflow } from "lucide-react";
import { Badge } from "./ui/Badge";
import { CopyButton } from "./ui/CopyButton";
import {
  buildInboundMcpSnippet,
  DEFAULT_MCP_URL,
  INBOUND_MCP_TOOLS,
  OUTBOUND_MCP_SNIPPET,
} from "../data/site-content";

export interface McpSecuritySectionProps {
  mcpUrl?: string;
}

export function McpSecuritySection({ mcpUrl = DEFAULT_MCP_URL }: McpSecuritySectionProps) {
  const inboundSnippet = buildInboundMcpSnippet(mcpUrl);

  return (
    <section id="mcp" className="bg-background py-14 sm:py-16">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          Two-way MCP on a zero-secret boundary
        </h2>
        <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-muted-foreground">
          Give sandboxed agents controlled access to your MCP tools, and let external coding agents drive builds, ephemeral E2E
          runs, and live previews over our hosted OAuth 2.1 + PKCE MCP server.
        </p>

        <div className="mt-7 overflow-hidden rounded-lg border border-border bg-card">
          <div className="grid divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-foreground">Connect SDLC-AI to any MCP server</h3>
                  <Badge variant="success">Shipped</Badge>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Attach remote HTTP/HTTPS MCP servers through the control-plane proxy—with AES-256-GCM secret injection, stage/tool glob
                  allowlists, and live connection probes—or run local stdio MCPs inside the sandbox.
                </p>
              </div>

              <div className="mt-4 border-t border-border pt-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-medium text-muted-foreground">agent.mcpServers (ProjectConfigV3)</span>
                  <CopyButton value={OUTBOUND_MCP_SNIPPET} label="Copy snippet" />
                </div>
                <pre className="overflow-x-auto rounded-md bg-secondary/50 p-3 font-mono text-[11.5px] leading-5 text-foreground">
                  <code>{OUTBOUND_MCP_SNIPPET}</code>
                </pre>
              </div>
            </div>

            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-foreground">Expose SDLC-AI as an MCP server</h3>
                  <Badge variant="success">Shipped (OAuth 2.1 + PKCE)</Badge>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Drop the Streamable HTTP endpoint into Claude, Codex, Grok Build, or OpenCode, approve access via OAuth 2.1 + PKCE
                  (or a scoped Bearer token), and delegate background PR builds, isolated E2E suites, and live branch previews.
                </p>
              </div>

              <div className="mt-4 border-t border-border pt-4">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-medium text-muted-foreground">Client mcpServers config (OAuth 2.1 + PKCE)</span>
                  <CopyButton value={inboundSnippet} label="Copy snippet" />
                </div>
                <pre className="overflow-x-auto rounded-md bg-secondary/50 p-3 font-mono text-[11.5px] leading-5 text-foreground">
                  <code>{inboundSnippet}</code>
                </pre>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {INBOUND_MCP_TOOLS.map((tool) => (
                    <code
                      key={tool}
                      className="rounded-md bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                    >
                      {tool}
                    </code>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        <div id="security" className="mt-6 overflow-hidden rounded-lg border border-border bg-card">
          <div className="border-b border-border bg-secondary/40 px-4 py-2.5 text-xs font-semibold text-foreground">
            Zero-Secret-Egress Boundary
          </div>
          <div className="grid divide-y divide-border lg:grid-cols-3 lg:divide-x lg:divide-y-0">
            <div className="min-w-0 p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <KeyRound className="h-4 w-4 text-primary" aria-hidden />
                <span>1. Isolated Sandbox</span>
              </div>
              <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
                Holds only an ephemeral HS256 Run JWT—never raw GitHub, LLM, or MCP credentials.
              </p>
            </div>

            <div className="min-w-0 p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <ShieldCheck className="h-4 w-4 text-primary" aria-hidden />
                <span>2. Scoped Control-Plane Proxies</span>
              </div>
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11.5px] text-foreground">
                <span className="inline-flex items-center gap-1">
                  <ArrowRight className="h-3 w-3 text-primary" aria-hidden />
                  /proxy/git (branch-locked)
                </span>
                <span className="inline-flex items-center gap-1">
                  <ArrowRight className="h-3 w-3 text-primary" aria-hidden />
                  /proxy/llm (usage-tapped)
                </span>
                <span className="inline-flex items-center gap-1">
                  <ArrowRight className="h-3 w-3 text-primary" aria-hidden />
                  /proxy/mcp (tool-filtered)
                </span>
              </p>
            </div>

            <div className="min-w-0 p-4 sm:p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Workflow className="h-4 w-4 text-primary" aria-hidden />
                <span>3. Upstream &amp; GitHub Actions</span>
              </div>
              <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
                Decrypts AES-256-GCM secrets only at egress and polls your repo&apos;s GitHub Actions deploy after merge.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

import { ArrowUpRight, CheckCircle2 } from "lucide-react";
import { GITHUB_REPO_URL, QUICKSTART_COMMANDS } from "../data/site-content";
import { CopyButton } from "./ui/CopyButton";

export function PricingQuickstartSection() {
  return (
    <section id="self-host" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail bp-divider bp-crosshairs px-4 py-14 sm:px-10 sm:py-16">
        <div className="max-w-2xl">
          <h2 className="text-balance text-2xl font-medium tracking-[-0.03em] leading-[1.14] text-foreground sm:text-4xl">
            Start free on hosted MCP, or self-host the entire stack.
          </h2>
          <p className="mt-2.5 text-[15px] leading-relaxed text-muted-foreground">
            Bring your own LLM keys with zero token markup—connect instantly in the cloud or run on Docker Desktop and AWS ECS Fargate.
          </p>
        </div>

        <div className="mt-8 grid gap-6 lg:grid-cols-12">
          <div className="bp-bezel-outer lg:col-span-5">
            <div className="bp-bezel-inner flex h-full flex-col justify-between p-6">
              <div>
                <h3 className="text-lg font-semibold tracking-tight text-foreground">Hosted Control Plane</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                  Connect any MCP client with OAuth 2.1 PKCE or sign in with GitHub to register repos and launch pipelines immediately.
                </p>

                <ul className="mt-5 space-y-2 border-t border-border pt-4 text-[13px] text-muted-foreground">
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                    <span>Zero-setup Hosted MCP (Claude, Codex, Grok, OpenCode)</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                    <span>Per-org AES-256-GCM vault &amp; Postgres RLS isolation</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                    <span>Browser-gated secrets &amp; human PR approval cockpit</span>
                  </li>
                </ul>
              </div>

              <div className="mt-6 flex flex-wrap gap-2.5">
                <a
                  href="#try-mcp"
                  className="inline-flex h-9 items-center whitespace-nowrap rounded-full bg-brand px-4 text-xs font-medium text-white shadow-sm transition-colors hover:bg-brand/90"
                >
                  Connect MCP Client
                </a>
                <a
                  href={GITHUB_REPO_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-full border border-border bg-card px-4 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
                >
                  <span>Source on GitHub</span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                </a>
              </div>
            </div>
          </div>

          <div id="quickstart" className="bp-bezel-outer lg:col-span-7">
            <div className="bp-bezel-inner flex h-full flex-col justify-between p-6">
              <div>
                <h3 className="text-lg font-semibold tracking-tight text-foreground">Open-Core Self-Host</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                  Requires Node.js 22+, pnpm 9.15+, and Docker Desktop (for local mode) or Terraform (for AWS ECS Fargate).
                </p>
              </div>

              <div className="mt-5 space-y-2.5">
                {QUICKSTART_COMMANDS.map((entry) => (
                  <div
                    key={entry.label}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-secondary/45 p-3 sm:flex-row sm:items-center"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">{entry.label}</p>
                      <p className="text-[11px] text-muted-foreground">{entry.note}</p>
                    </div>
                    <div className="flex min-w-0 max-w-full items-center justify-between gap-2 rounded-lg bg-console px-3 py-1.5 text-stone-100 sm:shrink-0">
                      <code className="min-w-0 overflow-x-auto whitespace-nowrap font-mono text-xs">{entry.command}</code>
                      <CopyButton value={entry.command} label="Copy" tone="dark" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

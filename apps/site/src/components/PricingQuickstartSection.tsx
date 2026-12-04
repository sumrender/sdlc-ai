import { ArrowUpRight, CheckCircle2, Play } from "lucide-react";
import { Badge } from "~/components/ui/Badge";
import { CopyButton } from "~/components/ui/CopyButton";
import { DEMO_VIDEO_URL, GITHUB_REPO_URL, PRICING_TIERS, QUICKSTART_COMMANDS } from "~/data/site-content";

export function PricingQuickstartSection() {
  return (
    <section id="pricing" className="border-y border-border bg-card py-14 sm:py-16">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            Open core to self-host. Cloud when you want zero ops.
          </h2>
          <Badge variant="outline">Pricing preview</Badge>
        </div>
        <p className="mt-2.5 max-w-[70ch] text-[15px] leading-relaxed text-muted-foreground">
          Bring your own LLM keys with zero token markup. Pay for managed sandboxes, warm boot pools, hosted MCP, concurrency, and
          team governance as Cloud rolls out.
        </p>

        <div className="mt-7 overflow-hidden rounded-lg border border-border bg-border">
          <div className="grid gap-px md:grid-cols-2 lg:grid-cols-4">
            {PRICING_TIERS.map((tier) => (
              <div key={tier.name} className="flex min-w-0 flex-col justify-between bg-card p-5">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-base font-semibold text-foreground">{tier.name}</h3>
                    <Badge variant={tier.badgeTone}>{tier.badge}</Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{tier.subtitle}</p>
                  <p className="mt-3 font-mono text-xl font-semibold text-foreground tabular">{tier.price}</p>

                  <ul className="mt-4 space-y-2 border-t border-border pt-4 text-[13px] text-muted-foreground">
                    {tier.features.map((feature) => (
                      <li key={feature} className="flex items-start gap-2">
                        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden />
                        <span className="leading-snug">{feature}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
          </div>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Cloud tiers and pricing are indicative roadmap targets while multi-tenancy, warm pools, and hosted MCP are in development.
        </p>

        <div id="quickstart" className="mt-10 overflow-hidden rounded-lg border border-border bg-background">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/40 px-5 py-4">
            <div>
              <h3 className="text-base font-semibold text-foreground">Self-host SDLC-AI locally or on AWS</h3>
              <p className="mt-0.5 text-[13px] text-muted-foreground">
                Requires Docker Desktop, Node.js 22+, and pnpm 9.15+. Use fake mode to explore with zero API keys.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={DEMO_VIDEO_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-input bg-card px-3 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
              >
                <Play className="h-3.5 w-3.5 text-primary" aria-hidden />
                <span>Watch demo</span>
              </a>
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
              >
                <span>Open GitHub</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
              </a>
            </div>
          </div>

          <div className="grid divide-y divide-border md:grid-cols-3 md:divide-x md:divide-y-0">
            {QUICKSTART_COMMANDS.map((entry) => (
              <div key={entry.label} className="flex min-w-0 flex-col justify-between gap-3 bg-card p-4">
                <div>
                  <p className="text-[13px] font-semibold text-foreground">{entry.label}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{entry.note}</p>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-md bg-secondary/60 px-2.5 py-2">
                  <code className="truncate font-mono text-xs text-foreground">{entry.command}</code>
                  <CopyButton value={entry.command} label="Copy" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

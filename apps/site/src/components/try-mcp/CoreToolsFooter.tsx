import { ShieldCheck } from "lucide-react";
import { INBOUND_MCP_TOOLS } from "../../data/site-content";

export function CoreToolsFooter() {
  return (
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
  );
}

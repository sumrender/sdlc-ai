import { useMemo } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import { buildMcpSetupPrompt } from "@sdlc-ai/shared";
import { useCopyToClipboard } from "../../lib/use-copy-to-clipboard";
import { cn } from "../../lib/utils";

export function SetupPromptBar({ mcpUrl }: { mcpUrl: string }) {
  const { status: promptCopyStatus, copy: copyPrompt } = useCopyToClipboard(2000);
  const setupPrompt = useMemo(() => buildMcpSetupPrompt({ mcpUrl, authMode: "oauth" }), [mcpUrl]);

  return (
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
          onClick={() => void copyPrompt(setupPrompt)}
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
  );
}

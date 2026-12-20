import { useMemo } from "react";
import { Check, Copy, Sparkles } from "lucide-react";
import { buildMcpSetupPrompt } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import { AuthModeToggle, type McpAuthSnippetMode } from "./AuthModeToggle";
import type { CreatedMcpToken } from "./CreatedTokenBanner";

export function SetupPromptSection({
  mcpUrl,
  authMode,
  onAuthModeChange,
  createdToken,
  org,
}: {
  mcpUrl: string;
  authMode: McpAuthSnippetMode;
  onAuthModeChange: (mode: McpAuthSnippetMode) => void;
  createdToken: CreatedMcpToken | null;
  org: { name: string; slug: string } | null;
}) {
  const setupPromptCopy = useCopyToClipboard();
  const orgName = org?.name;
  const orgSlug = org?.slug;
  const agentSetupPrompt = useMemo(
    () =>
      buildMcpSetupPrompt({
        mcpUrl,
        authMode,
        bearerToken: authMode === "bearer" ? (createdToken?.rawToken ?? null) : null,
        org: orgName !== undefined && orgSlug !== undefined ? { name: orgName, slug: orgSlug } : null,
      }),
    [mcpUrl, authMode, createdToken, orgName, orgSlug],
  );

  return (
    <Section title="Setup MCP in Your Coding Agent" aside={<AuthModeToggle mode={authMode} onChange={onAuthModeChange} />}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] text-foreground">
              Paste this single prompt into Claude Code, Cursor, Codex, OpenCode, or any agent. It configures the{" "}
              <code className="rounded bg-secondary px-1 py-0.5 font-mono text-xs">sdlc-ai</code> MCP connection,
              explains the full SDLC-AI pipeline and tools, and instructs the agent to audit{" "}
              <strong className="font-medium">all local dependencies</strong> (databases, caches, queues, migrations,
              and sidecars) before registering a repository.
            </p>
            {authMode === "bearer" && createdToken && (
              <p className="mt-1.5 text-xs text-amber-800">
                Pre-filled with your newly created Bearer token{" "}
                <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-[11px]">
                  {createdToken.token.tokenPrefix}…
                </code>
                .
              </p>
            )}
          </div>
          <Button
            type="button"
            size="sm"
            data-testid="copy-mcp-setup-prompt-btn"
            title={setupPromptCopy.state === "failed" ? COPY_FAILED_HINT : undefined}
            onClick={() => void setupPromptCopy.copy(agentSetupPrompt)}
            className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left sm:shrink-0 sm:whitespace-nowrap"
          >
            {setupPromptCopy.state === "copied" ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
            ) : (
              <Sparkles className="h-3.5 w-3.5" aria-hidden />
            )}
            {setupPromptCopy.state === "copied"
              ? "Prompt Copied"
              : setupPromptCopy.state === "failed"
                ? "Copy failed"
                : "Copy Prompt to Setup MCP in Your Agent"}
            {setupPromptCopy.state === "idle" && <Copy className="h-3.5 w-3.5 opacity-80" aria-hidden />}
          </Button>
        </div>
        {setupPromptCopy.state === "failed" && (
          <p role="alert" className="text-xs text-red-600">
            {COPY_FAILED_HINT} Expand &ldquo;Preview agent setup prompt&rdquo; below to copy it manually.
          </p>
        )}
        <details className="text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
            Preview agent setup prompt
          </summary>
          <pre
            data-testid="mcp-setup-prompt-preview"
            className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-white/10 bg-console p-3.5 font-mono text-[11px] leading-relaxed text-stone-100"
          >
            {agentSetupPrompt}
          </pre>
        </details>
      </div>
    </Section>
  );
}

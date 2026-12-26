import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { sanitizeReturnTo } from "@sdlc-ai/shared";
import { DEFAULT_SIGN_IN_URL } from "../data/site-content";
import { AuthNotices } from "./hero/AuthNotices";
import { HeroActions } from "./hero/HeroActions";
import { ProductWorkbench } from "./hero/ProductWorkbench";

export interface HeroWorkbenchProps {
  signInUrl?: string;
  githubOAuthEnabled?: boolean;
  isAuthenticated?: boolean;
  authenticatedUser?: { githubLogin: string; activeOrgName: string } | null;
  dashboardUrl?: string;
  authError?: string | null;
  devLoginSlot?: ReactNode;
}

export function HeroWorkbench({
  signInUrl = DEFAULT_SIGN_IN_URL,
  githubOAuthEnabled = true,
  isAuthenticated = false,
  authenticatedUser = null,
  dashboardUrl: rawDashboardUrl = "/",
  authError = null,
  devLoginSlot,
}: HeroWorkbenchProps) {
  const dashboardUrl = sanitizeReturnTo(rawDashboardUrl);

  return (
    <section id="top" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail px-4 pb-16 pt-10 sm:px-10 sm:pt-14">
        <AuthNotices
          authError={authError}
          authenticatedUser={isAuthenticated ? authenticatedUser : null}
          dashboardUrl={dashboardUrl}
        />

        <div className="flex justify-center">
          <a
            href="#try-mcp"
            className="inline-flex max-w-full items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-1.5 text-center text-xs font-medium text-muted-foreground shadow-sm transition-colors hover:border-brand/40 hover:text-foreground sm:rounded-full sm:py-1"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
            <span>Hosted OAuth 2.1 MCP server live — try free with Claude, Codex, Grok Build &amp; OpenCode</span>
            <ArrowRight className="h-3 w-3 shrink-0 text-brand" aria-hidden />
          </a>
        </div>

        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-4xl font-medium tracking-[-0.036em] leading-[1.08] text-foreground sm:text-5xl lg:text-[3.5rem]">
            Software pipelines, ephemeral E2E, and branch previews for coding agents.
          </h1>
          <p className="mx-auto mt-4 max-w-[62ch] text-[15px] leading-relaxed text-muted-foreground sm:text-base">
            Hand off tasks from planning to reviewed PRs, spin up multi-service Playwright suites on demand, and inspect
            live previews inside zero-secret sandboxes—from your browser or MCP.
          </p>

          <HeroActions
            signInUrl={signInUrl}
            githubOAuthEnabled={githubOAuthEnabled}
            isAuthenticated={isAuthenticated}
            dashboardUrl={dashboardUrl}
          />

          {devLoginSlot && (
            <div className="mx-auto mt-6 max-w-lg rounded-2xl border border-border bg-card p-4 text-left shadow-sm">
              {devLoginSlot}
            </div>
          )}
        </div>

        <ProductWorkbench />
      </div>
    </section>
  );
}

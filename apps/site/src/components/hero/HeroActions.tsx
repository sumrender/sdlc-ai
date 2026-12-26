import { ArrowRight, Github, Play } from "lucide-react";
import { DEMO_VIDEO_URL } from "../../data/site-content";

const OAUTH_DISABLED_REASON =
  "GitHub sign-in is not configured on this server yet. Ask the administrator to set the GitHub OAuth credentials.";

export interface HeroActionsProps {
  signInUrl: string;
  githubOAuthEnabled: boolean;
  isAuthenticated: boolean;
  dashboardUrl: string;
}

/** Hero call-to-action row, plus the note explaining a disabled GitHub sign-in. */
export function HeroActions({ signInUrl, githubOAuthEnabled, isAuthenticated, dashboardUrl }: HeroActionsProps) {
  return (
    <>
      <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
        {isAuthenticated ? (
          <>
            <a
              href={dashboardUrl}
              className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
            >
              <span>Continue to Dashboard</span>
              <ArrowRight className="h-4 w-4 shrink-0" aria-hidden />
            </a>
            {githubOAuthEnabled && (
              <a
                href={signInUrl}
                data-testid="github-oauth-login-btn"
                className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-border bg-card px-4 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-secondary"
              >
                <Github className="h-4 w-4 shrink-0" aria-hidden />
                <span>Switch account</span>
              </a>
            )}
          </>
        ) : githubOAuthEnabled ? (
          <a
            href={signInUrl}
            data-testid="github-oauth-login-btn"
            className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
          >
            <Github className="h-4 w-4 shrink-0" aria-hidden />
            <span>Sign in with GitHub</span>
          </a>
        ) : (
          <button
            type="button"
            disabled
            title={OAUTH_DISABLED_REASON}
            aria-describedby="github-oauth-disabled-note"
            data-testid="github-oauth-login-disabled-btn"
            className="inline-flex h-10 cursor-not-allowed items-center gap-2 whitespace-nowrap rounded-full bg-primary/50 px-5 text-sm font-medium text-primary-foreground/85"
          >
            <Github className="h-4 w-4 shrink-0" aria-hidden />
            <span>Sign in with GitHub</span>
          </button>
        )}

        <a
          href="#try-mcp"
          className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-brand bg-card px-5 text-sm font-medium text-brand shadow-sm transition-colors hover:bg-brand-soft"
        >
          <span>Connect via MCP</span>
          <span className="flex shrink-0 -space-x-1" aria-hidden>
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand-soft font-mono text-[9px] font-semibold text-brand ring-1 ring-card">
              C
            </span>
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-secondary font-mono text-[9px] font-semibold text-foreground ring-1 ring-card">
              X
            </span>
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-secondary font-mono text-[9px] font-semibold text-foreground ring-1 ring-card">
              G
            </span>
          </span>
        </a>

        <a
          href={DEMO_VIDEO_URL}
          target="_blank"
          rel="noreferrer"
          className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <Play className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden />
          <span>Demo</span>
        </a>
      </div>

      {!isAuthenticated && !githubOAuthEnabled && (
        <p id="github-oauth-disabled-note" className="mx-auto mt-3 max-w-lg text-xs text-muted-foreground">
          {OAUTH_DISABLED_REASON}
        </p>
      )}
    </>
  );
}

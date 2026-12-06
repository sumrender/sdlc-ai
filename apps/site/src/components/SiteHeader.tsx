import { useState } from "react";
import { ArrowRight, ArrowUpRight, Github, Menu, X } from "lucide-react";
import { DEFAULT_SIGN_IN_URL, GITHUB_REPO_URL, SITE_NAV_ITEMS } from "../data/site-content";

export interface SiteHeaderProps {
  signInUrl?: string;
  githubOAuthEnabled?: boolean;
  isAuthenticated?: boolean;
  dashboardUrl?: string;
}

export function SiteHeader({
  signInUrl = DEFAULT_SIGN_IN_URL,
  githubOAuthEnabled = true,
  isAuthenticated = false,
  dashboardUrl = "/",
}: SiteHeaderProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-card">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
        <a href="#top" className="flex items-center gap-2.5 text-foreground no-underline">
          <span
            aria-hidden
            className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#f6821f] text-xs font-bold text-white"
          >
            S
          </span>
          <span className="text-sm font-semibold tracking-tight">SDLC-AI</span>
        </a>

        <nav aria-label="Primary" className="ml-4 hidden items-center gap-1 md:flex">
          {SITE_NAV_ITEMS.map((item) => (
            <a
              key={item.href}
              href={item.href}
              className="rounded-md px-2.5 py-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              {item.label}
            </a>
          ))}
        </nav>

        <div className="ml-auto hidden items-center gap-2 md:flex">
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-input bg-card px-3 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
          >
            <span>GitHub</span>
            <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          </a>
          <a
            href="#quickstart"
            className="inline-flex h-8 items-center rounded-lg border border-input bg-card px-3 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
          >
            Self-Host
          </a>
          {isAuthenticated ? (
            <a
              href={dashboardUrl}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
            >
              <span>Dashboard</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </a>
          ) : githubOAuthEnabled ? (
            <a
              href={signInUrl}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
            >
              <Github className="h-3.5 w-3.5" aria-hidden />
              <span className="hidden lg:inline">Sign in with GitHub</span>
              <span className="lg:hidden">Sign in</span>
            </a>
          ) : (
            <button
              type="button"
              disabled
              className="inline-flex h-8 cursor-not-allowed items-center gap-1.5 rounded-lg bg-primary/50 px-3.5 text-[13px] font-medium text-primary-foreground/85"
            >
              <Github className="h-3.5 w-3.5" aria-hidden />
              <span>Sign in</span>
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={() => setMobileMenuOpen((v) => !v)}
          aria-expanded={mobileMenuOpen}
          aria-controls="mobile-site-nav"
          aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
          className="ml-auto inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-card text-foreground transition-colors hover:bg-secondary md:hidden"
        >
          {mobileMenuOpen ? <X className="h-4 w-4" aria-hidden /> : <Menu className="h-4 w-4" aria-hidden />}
        </button>
      </div>

      {mobileMenuOpen && (
        <div id="mobile-site-nav" className="border-t border-border bg-card px-4 py-3 md:hidden">
          <nav aria-label="Mobile" className="flex flex-col gap-1">
            {SITE_NAV_ITEMS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-md px-2.5 py-2 text-sm font-medium text-foreground hover:bg-secondary"
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
            <div className="flex items-center gap-2">
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-input bg-card px-3 text-sm font-medium text-foreground"
              >
                <span>GitHub</span>
                <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              </a>
              <a
                href="#quickstart"
                onClick={() => setMobileMenuOpen(false)}
                className="inline-flex h-9 flex-1 items-center justify-center rounded-lg border border-input bg-card px-3 text-sm font-medium text-foreground"
              >
                Self-Host
              </a>
            </div>
            {isAuthenticated ? (
              <a
                href={dashboardUrl}
                onClick={() => setMobileMenuOpen(false)}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground"
              >
                <span>Continue to Dashboard</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden />
              </a>
            ) : githubOAuthEnabled ? (
              <a
                href={signInUrl}
                onClick={() => setMobileMenuOpen(false)}
                className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground"
              >
                <Github className="h-4 w-4" aria-hidden />
                <span>Sign in with GitHub</span>
              </a>
            ) : (
              <button
                type="button"
                disabled
                className="inline-flex h-9 w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-lg bg-primary/50 px-3 text-sm font-medium text-primary-foreground/85"
              >
                <Github className="h-4 w-4" aria-hidden />
                <span>Sign in with GitHub</span>
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}

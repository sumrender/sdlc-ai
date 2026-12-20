import { useEffect, useState } from "react";
import { ArrowRight, ArrowUpRight, Menu, X } from "lucide-react";
import { sanitizeReturnTo } from "@sdlc-ai/shared";
import { DEFAULT_SIGN_IN_URL, GITHUB_REPO_URL, SITE_NAV_ITEMS } from "../data/site-content";
import { cn } from "../lib/utils";
import { BrandMark } from "./ui/BrandMark";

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
  dashboardUrl: rawDashboardUrl = "/",
}: SiteHeaderProps) {
  const dashboardUrl = sanitizeReturnTo(rawDashboardUrl);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileMenuOpen]);

  return (
    <header className="sticky top-0 z-30 pt-3">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div
          style={{ transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" }}
          className={cn(
            "flex h-14 items-center gap-3 px-4 transition-all duration-300 motion-reduce:transition-none",
            scrolled
              ? "rounded-full border border-border bg-card/85 shadow-[0_8px_28px_-12px_rgba(20,18,16,0.16)] backdrop-blur-md"
              : "rounded-full border border-border/80 bg-card/75 backdrop-blur-sm",
          )}
        >
          <a href="#top" className="flex shrink-0 items-center gap-2.5 whitespace-nowrap text-foreground no-underline">
            <BrandMark size="md" />
            <span className="text-sm font-semibold tracking-tight">SDLC-AI</span>
          </a>

          <nav aria-label="Primary" className="ml-2 hidden items-center gap-1 lg:flex xl:ml-4">
            {SITE_NAV_ITEMS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="ml-auto hidden shrink-0 items-center gap-2 lg:flex">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <span>GitHub</span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            </a>
            <a
              href="#try-mcp"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-brand/35 bg-brand-soft px-3 text-[13px] font-medium text-brand transition-colors hover:bg-brand/15"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" aria-hidden />
              <span>Connect MCP</span>
            </a>
            {isAuthenticated ? (
              <a
                href={dashboardUrl}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-3.5 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
              >
                <span>Dashboard</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
              </a>
            ) : githubOAuthEnabled ? (
              <a
                href={signInUrl}
                className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-full bg-primary px-3.5 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
              >
                Sign in with GitHub
              </a>
            ) : (
              <button
                type="button"
                disabled
                title="GitHub sign-in is not configured on this server"
                className="inline-flex h-8 shrink-0 cursor-not-allowed items-center whitespace-nowrap rounded-full bg-primary/50 px-3.5 text-[13px] font-medium text-primary-foreground/85"
              >
                Sign in with GitHub
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            aria-expanded={mobileMenuOpen}
            aria-controls="mobile-site-nav"
            aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
            className="ml-auto inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border bg-card text-foreground transition-colors hover:bg-secondary lg:hidden"
          >
            {mobileMenuOpen ? <X className="h-4 w-4" aria-hidden /> : <Menu className="h-4 w-4" aria-hidden />}
          </button>
        </div>

        {mobileMenuOpen && (
          <div
            id="mobile-site-nav"
            className="mt-2 rounded-2xl border border-border bg-card p-3 shadow-lg lg:hidden"
          >
            <nav aria-label="Mobile" className="flex flex-col gap-1">
              {SITE_NAV_ITEMS.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-lg px-3 py-2 text-sm font-medium text-foreground hover:bg-secondary"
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
                  className="inline-flex h-9 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-border bg-card px-3 text-sm font-medium text-foreground"
                >
                  <span>GitHub</span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                </a>
                <a
                  href="#try-mcp"
                  onClick={() => setMobileMenuOpen(false)}
                  className="inline-flex h-9 flex-1 items-center justify-center whitespace-nowrap rounded-full border border-brand/35 bg-brand-soft px-3 text-sm font-medium text-brand"
                >
                  Connect MCP
                </a>
              </div>
              {isAuthenticated ? (
                <a
                  href={dashboardUrl}
                  onClick={() => setMobileMenuOpen(false)}
                  className="inline-flex h-9 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-3 text-sm font-medium text-primary-foreground"
                >
                  <span>Dashboard</span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
                </a>
              ) : githubOAuthEnabled ? (
                <a
                  href={signInUrl}
                  onClick={() => setMobileMenuOpen(false)}
                  className="inline-flex h-9 w-full items-center justify-center whitespace-nowrap rounded-full bg-primary px-3 text-sm font-medium text-primary-foreground"
                >
                  Sign in with GitHub
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  title="GitHub sign-in is not configured on this server"
                  className="inline-flex h-9 w-full cursor-not-allowed items-center justify-center whitespace-nowrap rounded-full bg-primary/50 px-3 text-sm font-medium text-primary-foreground/85"
                >
                  Sign in with GitHub
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </header>
  );
}

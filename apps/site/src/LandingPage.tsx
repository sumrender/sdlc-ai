import type { ReactNode } from "react";
import { sanitizeReturnTo } from "@sdlc-ai/shared";
import { CorePillarsSection } from "./components/CorePillarsSection";
import { HeroWorkbench } from "./components/HeroWorkbench";
import { McpSecuritySection } from "./components/McpSecuritySection";
import { PricingQuickstartSection } from "./components/PricingQuickstartSection";
import { SiteFooter } from "./components/SiteFooter";
import { SiteHeader } from "./components/SiteHeader";
import { TryMcpSection } from "./components/TryMcpSection";
import { DEFAULT_MCP_URL, DEFAULT_SIGN_IN_URL } from "./data/site-content";

export interface LandingPageProps {
  signInUrl?: string;
  githubOAuthEnabled?: boolean;
  isAuthenticated?: boolean;
  authenticatedUser?: { githubLogin: string; activeOrgName: string } | null;
  dashboardUrl?: string;
  mcpUrl?: string;
  authError?: string | null;
  devLoginSlot?: ReactNode;
}

export function LandingPage({
  signInUrl = DEFAULT_SIGN_IN_URL,
  githubOAuthEnabled = true,
  isAuthenticated = false,
  authenticatedUser = null,
  dashboardUrl: rawDashboardUrl = "/",
  mcpUrl = DEFAULT_MCP_URL,
  authError = null,
  devLoginSlot,
}: LandingPageProps) {
  const dashboardUrl = sanitizeReturnTo(rawDashboardUrl);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <SiteHeader
        signInUrl={signInUrl}
        githubOAuthEnabled={githubOAuthEnabled}
        isAuthenticated={isAuthenticated}
        dashboardUrl={dashboardUrl}
      />
      <main id="main-content" tabIndex={-1} className="focus:outline-none">
        <HeroWorkbench
          signInUrl={signInUrl}
          githubOAuthEnabled={githubOAuthEnabled}
          isAuthenticated={isAuthenticated}
          authenticatedUser={authenticatedUser}
          dashboardUrl={dashboardUrl}
          authError={authError}
          devLoginSlot={devLoginSlot}
        />
        <TryMcpSection mcpUrl={mcpUrl} />
        <CorePillarsSection />
        <McpSecuritySection />
        <PricingQuickstartSection />
      </main>
      <SiteFooter />
    </div>
  );
}

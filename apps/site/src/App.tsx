import { CorePillarsSection } from "~/components/CorePillarsSection";
import { HeroWorkbench } from "~/components/HeroWorkbench";
import { McpSecuritySection } from "~/components/McpSecuritySection";
import { PricingQuickstartSection } from "~/components/PricingQuickstartSection";
import { SiteFooter } from "~/components/SiteFooter";
import { SiteHeader } from "~/components/SiteHeader";

export function App() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-xs focus:font-medium focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <SiteHeader />
      <main id="main-content">
        <HeroWorkbench />
        <CorePillarsSection />
        <McpSecuritySection />
        <PricingQuickstartSection />
      </main>
      <SiteFooter />
    </div>
  );
}

import { DEMO_VIDEO_URL, GITHUB_REPO_URL, SITE_NAV_ITEMS } from "../data/site-content";

export function SiteFooter() {
  return (
    <footer className="bg-background py-10">
      <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-6 px-4 sm:flex-row sm:items-center sm:px-6">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span
            aria-hidden
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[#f6821f] text-[11px] font-bold text-white"
          >
            S
          </span>
          <span className="whitespace-nowrap text-sm font-semibold text-foreground">SDLC-AI</span>
          <span className="text-xs text-muted-foreground">Autonomous software factory &amp; live preview cloud</span>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
          {SITE_NAV_ITEMS.map((item) => (
            <a key={item.href} href={item.href} className="transition-colors hover:text-foreground">
              {item.label}
            </a>
          ))}
          <a href={DEMO_VIDEO_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-foreground">
            Demo
          </a>
          <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-foreground">
            GitHub
          </a>
        </div>
      </div>
    </footer>
  );
}

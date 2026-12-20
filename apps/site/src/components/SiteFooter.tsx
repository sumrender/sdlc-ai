import { DEMO_VIDEO_URL, GITHUB_REPO_URL, SITE_NAV_ITEMS } from "../data/site-content";
import { BrandMark } from "./ui/BrandMark";

export function SiteFooter() {
  return (
    <footer className="mt-10 bg-[#0e0d0c] text-stone-300">
      <div className="mx-auto max-w-6xl px-4 pb-12 pt-12 sm:px-10">
        <div className="flex flex-wrap items-center justify-between gap-6 border-b border-white/10 pb-8">
          <div>
            <div className="flex items-center gap-2.5 text-white">
              <BrandMark size="md" />
              <span className="text-sm font-semibold tracking-tight">SDLC-AI</span>
            </div>
            <p className="mt-2 text-xs text-stone-400">
              Autonomous software factory &middot; Ephemeral E2E &middot; Live branch previews
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-stone-400">
            {SITE_NAV_ITEMS.map((item) => (
              <a key={item.href} href={item.href} className="transition-colors hover:text-white">
                {item.label}
              </a>
            ))}
            <a href={DEMO_VIDEO_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-white">
              Demo
            </a>
            <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" className="transition-colors hover:text-white">
              GitHub
            </a>
          </div>
        </div>

        <div className="relative mt-8 overflow-hidden rounded-2xl border border-white/10 bg-[#141312] px-6 py-10 text-center">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 opacity-20"
            style={{
              backgroundImage: "radial-gradient(circle, rgba(234, 88, 12, 0.5) 1.25px, transparent 1.5px)",
              backgroundSize: "14px 14px",
            }}
          />
          <div className="relative z-10 flex flex-col items-center">
            <div aria-hidden="true" className="font-matrix text-3xl font-bold tracking-[0.18em] text-white/20 sm:text-6xl">
              SDLC &middot; AI
            </div>
            <a
              href="#try-mcp"
              className="mt-5 inline-flex max-w-full items-center gap-2 rounded-2xl border border-orange-500/40 bg-orange-500/15 px-4 py-1.5 text-center text-xs font-medium text-orange-300 transition-colors hover:bg-orange-500/25 sm:rounded-full"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-400" aria-hidden />
              <span>Connect your coding agent via OAuth 2.1 MCP &rarr;</span>
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}

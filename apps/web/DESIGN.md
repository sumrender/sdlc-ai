# Design

<!-- impeccable:design-schema 1 -->

## World: Factory Blueprint

The visual identity of SDLC-AI bridges high-contrast engineering clarity (`context.dev` architectural rails, double-bezel cards, editorial display tracking, dot-matrix data motifs) with SDLC-AI's own **Factory Blueprint** character: warm alabaster paper, crisp white card surfaces, warm stone headers, deep graphite ink primary actions & typography, Signal Orange `#ea580c` / `#f6821f` accents, and dark charcoal `#121214` hardware console surfaces for terminals, logs, code blocks, and security architecture bands.

## Palette

- **Paper canvas (`--background`)**: Warm alabaster `40 14% 97%` (`#fafaf8`)
- **Elevated card surface (`--card`)**: Crisp white `#ffffff` with `1px` warm hairline borders `35 16% 87%` (`#e4e0da`)
- **Secondary stone (`--secondary`)**: Warm stone `35 20% 94%` (`#f3efe9`) for table/column headers, pill tabs, and double-bezel outer rings
- **Ink (`--foreground`)**: Deep graphite `24 10% 8%` (`#141210`); muted secondary `25 6% 39%` (`>= 4.5:1` contrast)
- **Primary control (`--primary`)**: Deep graphite ink `24 10% 8%` (`#141210`, foreground `#fafaf8`) for decisive primary CTAs
- **Brand Signal (`--brand`)**: Signal Orange `21 90% 48%` (`#ea580c` / `#f6821f` mark) with warm apricot tint (`28 100% 95%`) for active status indicators, blueprint crosshairs, and focus rings (`--ring`)
- **Hardware console (`--console`)**: Deep charcoal `240 6% 7%` (`#121214`) for embedded terminals, live run logs, code snippets, the Zero-Secret Security Architecture dark band, and the dark editorial footer
- **Semantic status**: Emerald (`COMPLETED` / `PASS`), Amber (`WAITING` / `PAUSED`), Signal Orange (`RUNNING`), Crimson (`FAILED` / `REJECT`) — soft tinted pills with clean dot/icon indicators, never noisy glows

## Typography

- **Display & UI (`font-sans`)**: **Rethink Sans** (with system grotesque fallbacks), optical `400`–`500` weights for large display headings (`letter-spacing: -0.036em`, `line-height: 1.08`), clean `500`–`600` for card/section titles, `text-balance` on headlines
- **Code & Telemetry (`font-mono`)**: **JetBrains Mono** (`ui-monospace`, tabular numerals) for SHAs, branches, logs, MCP snippets, and timestamps
- **Hardware Matrix (`font-matrix`)**: **Doto** for dot-matrix watermarks and telemetry callouts

## Material & Depth

- **Persuade surfaces (`apps/site` & `/login`)**: `1px` vertical structural rails (`.bp-rail`), section dividers with Signal Orange `+` crosshair markers (`.bp-crosshairs`), double-bezel nested cards (`.bp-bezel-outer` wrapping `.bp-bezel-inner`), and a charcoal dot-matrix console frame (`.bp-console-frame`) around interactive product previews.
- **Operate surfaces (`apps/web`)**: Frosted alabaster sticky top bar (`backdrop-blur-md`), crisp paper left sidebar with warm-stone active state and subtle Signal Orange dot indicator, architectural `rounded-xl` cards/Kanban columns with warm stone header strips, dark charcoal `#121214` code/command blocks, and zero kickers/eyebrows or thick colored left/right border stripes.
- **Browser surfaces**: Warm orange `::selection`, `caret-color: hsl(var(--brand))`, thin warm-stone custom scrollbars, clean focus-visible rings with `2px` offset, and `text-underline-offset: 3px`.

## Composition

- **Landing showcase (`/login` & `apps/site`)**:
  1. Scroll-morphing frosted glass pill header (`BrandMark` · `Product` · `Try MCP` · `Security` · `Self-Host` · `GitHub` · `Connect MCP` · `Sign in with GitHub`)
  2. Hero with concise two-line Rethink Sans headline, dual pills (`Sign in with GitHub` + `Connect via MCP`), and 3-tab framed Workbench (`Factory Pipeline` stepped trace · `Ephemeral E2E` · `Live Preview`) — no duplicate MCP config inside Hero
  3. **Try for free with our MCP (`#try-mcp`)**: Single source of truth for MCP setup with 5-client switcher (`Claude`, `Codex`, `Grok Build`, `OpenCode`, `Other`) and compact Tool Surface strip
  4. Core Sandbox Capabilities Bento (asymmetric 2x2 double-bezel grid)
  5. **Zero-Secret Security Architecture (`#security`)**: Dark `#121214` contrast break with zero MCP config duplication
  6. Hosted Free MCP vs Open-Core Self-Host split (`#self-host`)
  7. Dark charcoal footer with Doto `SDLC · AI` halftone watermark and floating agent CTA
- **Control plane (`apps/web`)**: Consistent Factory Blueprint shell across Board, Task Detail cockpit, Settings, Organization, E2E Runs, MCP Access, and OAuth Authorize.

## Motion

- Emphasized `cubic-bezier(0.22, 1, 0.36, 1)` transitions for sticky pill header morphing and tab switches; spring card layout transitions on the Kanban board; `prefers-reduced-motion: reduce` honored globally.

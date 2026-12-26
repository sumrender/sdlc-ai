# @sdlc-ai/site

Standalone static product website for **SDLC-AI**, built with Vite, React 19, and Tailwind CSS using the **Cloudflare-Dash Ops** design system (`apps/web/DESIGN.md`).

## Scripts

Run from the repository root:

```sh
# Local development server (http://localhost:4000)
pnpm --filter @sdlc-ai/site dev

# Typecheck
pnpm --filter @sdlc-ai/site typecheck
pnpm --filter @sdlc-ai/site test

# Static production build (outputs to apps/site/dist/)
pnpm --filter @sdlc-ai/site build

# Preview production bundle locally
pnpm --filter @sdlc-ai/site preview

# Build and deploy static bundle to Cloudflare Workers Static Assets
pnpm --filter @sdlc-ai/site deploy
```

## Hosting

Configured via `apps/site/wrangler.jsonc` for Cloudflare Workers with Static Assets (`sdlc-ai-site`). The `apps/site/dist/` directory is a pure static bundle and can also be deployed to any static host.

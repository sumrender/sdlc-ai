## Agent skills
- Use strict typescript. Don't use any

### Issue tracker

Issues are tracked in GitHub Issues for `sumrender/sdlc-ai`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five canonical triage labels as-is (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`CONTEXT.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Product backlog

Planned SaaS and product features (multi-tenancy, hosted inbound MCP, warm sandbox pools, standalone ephemeral E2E environments, team governance/budgets, BYOC) are tracked in `TODO.md` at the repo root.

### Cloudflare Access (production smoke checks)

`https://sdlc.sumrender.in` is gated by Cloudflare Access. For automated HTTP or smoke checks against production:
- Load `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` from `~/.cloudflared/sdlc-ai-service-token.env`.
- Send them as `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers (`scripts/aws-deploy.sh` loads this file automatically during deploy verification).
- Never echo, log, or commit the token values.

Refer `/CLAUDE.md` and `/TODO.md` (planned SaaS & product backlog)

For production HTTP/smoke checks against `https://sdlc.sumrender.in` (behind Cloudflare Access), load `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` from `~/.cloudflared/sdlc-ai-service-token.env` and pass them as `CF-Access-Client-Id` and `CF-Access-Client-Secret` request headers (never print or commit raw token values).


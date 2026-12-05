# SDLC-AI SaaS & Product Roadmap (`TODO.md`)

Planned capabilities to evolve SDLC-AI from a single-tenant open-core control plane into a multi-tenant Managed Cloud and agent-callable software factory.

## 1. Multi-Tenancy & Auth
- [x] Multi-tenant workspaces/organizations and strict tenant isolation in PostgreSQL
- [x] GitHub OAuth sign-in & GitHub App installation flow
- [x] Per-tenant encrypted secret vaults (`project_secrets`) & isolated S3 artifact / EFS cache prefixes

## 2. Hosted Inbound MCP Server (Agent-First Wedge)
- [ ] Public authenticated Control-Plane MCP endpoint (`/mcp`) with workspace-scoped Bearer tokens
- [ ] Self-serve user/agent registration flow issuing copyable MCP config for Claude Code, Cursor, OpenCode, and other MCP clients
- [ ] Exposed inbound MCP tools:
  - `register_project` — onboard a GitHub repository and generate `ProjectConfigV3`
  - `create_task` — queue a factory task from a prompt, GitHub issue, or existing PR
  - `get_task_status` — inspect stage, exit gate status, PR URL, and reviewer findings
  - `steer_task` — answer a Planner clarifying question or steer an active Development run
  - `run_ephemeral_e2e` — launch an isolated full-stack E2E environment, run tests, and tear down
  - `start_preview` / `tail_preview_logs` / `promote_preview` — manage live full-stack branch previews

## 3. Warm Sandbox Pools & Sub-10s Boot Times
- [ ] Pre-warmed container / microVM pools for common runtime images
- [ ] Shared dependency layer caches (`pnpm`, `mise`, Playwright browsers) and fast pre-seeded database snapshots to eliminate cold Fargate boot delays

## 4. Ephemeral On-Demand E2E Environments (Standalone / CI-Callable)
- [ ] First-class workflow to spin up an entire multi-service architecture + sidecars (Postgres, Redis, etc.), run Playwright or custom E2E suites, capture video/HTML reports, and tear down cleanly—without polluting shared dev/staging environments or maintaining dedicated E2E infrastructure
- [ ] Triggerable directly via API, GitHub Actions, or Inbound MCP without requiring a full coding task

## 5. Zero-Config Wildcard Previews & Stakeholder Loop
- [ ] Managed wildcard HTTPS routing (`*.preview.<domain>`) with automatic TLS
- [ ] Shareable, access-controlled preview links (GitHub / SSO / magic-link gated)
- [ ] Visual preview feedback overlay so PMs/designers can comment directly on a live preview and feed annotations into `steer_task` / Reject loops

## 6. Auto-Onboarding & Repo Learning
- [ ] Built-in Onboarding Agent to inspect a repository and generate/update `ProjectConfigV3` automatically
- [ ] Cross-run reviewer memory (learning from accepted vs. dismissed AI review findings) and PR cycle / test-flake analytics

## 7. Team Governance, Budgets & BYOC
- [ ] Org RBAC & merge approval policies (who can approve merges to `main`, who can manage project secrets)
- [ ] Per-repo / per-workspace token & sandbox compute budgets, concurrency caps, and audit log exports
- [ ] Bring Your Own Cloud (BYOC): hosted control plane orchestrating ECS Fargate workers inside a customer's own AWS VPC

## 8. Billing & Usage Metering
- [ ] Sandbox compute-minute metering and concurrency enforcement per plan tier
- [ ] Stripe billing integration (with zero-markup BYOK LLM keys by default)

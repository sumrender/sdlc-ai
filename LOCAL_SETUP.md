# Local Setup Guide

This guide covers running **SDLC-AI** completely locally — both in **Fake Mode** (fast UI & pipeline exploration without external keys or Docker sandboxes) and in **Live Docker Mode** (real GitHub repos, real LLM runs, isolated containers, sidecars, and `mise` toolchains).

---

## 1. Prerequisites

- **Docker Desktop** (running; used for PostgreSQL 16 and ephemeral worker/sidecar containers)
- **Node.js 22+** (tested on Node 24)
- **pnpm 9.15+** (`corepack enable && corepack prepare pnpm@9.15.0 --activate`)
- *(Optional, live mode)* GitHub Personal Access Token (`repo` scope) and an LLM API key (`OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`)

First-time workspace install:

```bash
pnpm install
cp .env.example .env
```

Generate a 32-byte encryption key for per-project secrets in `.env`:

```bash
openssl rand -hex 32
```

Paste the output into `SECRETS_ENCRYPTION_KEY=` in `.env`.

---

## 2. `.env` Reference

All environment variables are validated by [`apps/api/src/env.ts`](apps/api/src/env.ts). See [`.env.example`](.env.example) for defaults.

### Core Infrastructure

| Variable | Required? | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | **Yes** | `postgres://sdlc:sdlc@localhost:5959/sdlc` | PostgreSQL 16 connection string (matches [`docker-compose.yml`](docker-compose.yml)). |
| `PORT` | No | `4000` | Control Plane API listen port. |
| `CONTROL_PLANE_URL` | No | `http://localhost:3000` | Allowed Web UI origin for strict CORS. |
| `SECRETS_ENCRYPTION_KEY` | **Required when `SDLC_FAKES=false`** | *(unset)* | 64-char hex (or 32-byte base64) key for AES-256-GCM encryption of `project_secrets` in Postgres. |
| `SECRETS_ENCRYPTION_KEY_PREVIOUS` | No | *(unset)* | Previous encryption key for zero-downtime key rotation reads. |
| `RUN_TOKEN_SECRET` | No | *(derived from `SECRETS_ENCRYPTION_KEY`)* | Optional dedicated HMAC secret for signing short-lived worker Run JWTs. |
| `ARTIFACTS_DIR` | No | `./artifacts` | Directory where logs, reports, traces, screenshots, and videos are stored locally. |

### Execution & Runtime Images

| Variable | Required? | Default | Purpose |
| --- | --- | --- | --- |
| `SDLC_FAKES` | No | `false` | Set `true` to replace Docker, GitHub, LLM, and deploy providers with fast scripted fakes. |
| `SDLC_RESUME_ON_START` | No | `true` | Automatically resume open `RUNNING` tasks on API boot (`false` leaves seeded tasks untouched). |
| `EXECUTION_PLANE` | No | `local-docker` | Execution backend: `local-docker` (or `docker`), `ecs`, or `fake`. |
| `RUNTIME_IMAGE` | No | `sdlc-ai-runtime:local` | Universal Alpine init-container image injected read-only at `/opt/sdlc-runtime` into every worker container. |
| `SANDBOX_IMAGE` | No | `mcr.microsoft.com/playwright:v1.62.1-noble` | Default stock container image when a project's `runtime.image` is omitted. |
| `WORKER_CONTROL_PLANE_URL` | No | `http://host.docker.internal:<PORT>` | Override if containers reach the API at a non-default address. |
| `DOCKER_BIN` | No | `docker` | Path/name of the Docker CLI binary. |
| `MAX_GLOBAL_CONCURRENT_TASKS` | No | `4` | Global cap across all projects (`1–50`) protecting local CPU/RAM. |

### LLM Provider Fallbacks & Default Models

Per-project secrets and `config.agent` overrides take precedence; host `.env` values act as fallbacks inside the Control Plane LLM egress proxy ([`apps/api/src/routes/internal.ts`](apps/api/src/routes/internal.ts)):

| Variable | Purpose |
| --- | --- |
| `OPENCODE_API_KEY` | Fallback key for OpenCode Zen (`opencode/<model>`). |
| `ANTHROPIC_API_KEY` | Fallback key for `anthropic/<model>` (e.g. `anthropic/claude-sonnet-4-5`). |
| `OPENAI_API_KEY` | Fallback key for `openai/<model>` (e.g. `openai/gpt-4o`). |
| `GEMINI_API_KEY` | Fallback key for `google/<model>` (e.g. `google/gemini-2.5-flash`). |
| `MODEL_DEVELOPER` | Default coding model when a project omits `agent.models.developer`. |
| `MODEL_FAST` | Default planning/review model when a project omits `agent.models.fast`. |

*(Optional `S3_ARTIFACTS_BUCKET` and `AWS_REGION` switch `ArtifactStore` to S3 mode.)*

> **Where `GITHUB_TOKEN` lives:** `GITHUB_TOKEN` and project runtime secrets (`DB_PASSWORD`, `RENDER_API_KEY`, `CF_API_TOKEN`, custom `${{ secrets.NAME }}`) are entered per-project in the UI (create/settings form) and stored encrypted in Postgres `project_secrets`. Raw GitHub and LLM keys never enter sandbox containers — workers authenticate with scoped Run JWTs through `/internal/proxy/git` and `/internal/proxy/llm`.

---

## 3. Starting & Stopping Everything

Use the root helper scripts (both are safe to re-run at any time):

### Start (`./start-sdlc.sh`)

```bash
# Live Docker mode (uses .env; builds sdlc-ai-runtime:local if missing, runs idempotent migrations)
./start-sdlc.sh

# Fake mode + seed sample data (no LLM keys or Docker sandboxes needed)
./start-sdlc.sh --fakes --seed

# Force rebuild of the universal runtime init image before booting
./start-sdlc.sh --rebuild-runtime
```

What `./start-sdlc.sh` does:
1. Checks Docker & `pnpm` and cleanly stops any previously running SDLC API/Web processes.
2. Starts Postgres (`docker compose up -d postgres`) and waits for `pg_isready`.
3. Runs `pnpm db:migrate` (always idempotent) and optional non-destructive `pnpm db:seed` (skips existing projects and preserves existing tasks; run `pnpm db:seed:reset` / `pnpm db:seed -- --reset` to explicitly reset the seeded projects and their tasks).
4. Builds `sdlc-ai-runtime:local` (`pnpm sandbox:build`) when running live if not present yet.
5. Starts `@sdlc-ai/api` (`:4000`) and `@sdlc-ai/web` (`:3000`), logs to `.sdlc-run/api.log` and `.sdlc-run/web.log`, and waits until both respond with HTTP 200.

Open **http://localhost:3000** once ready. Tail live logs with:

```bash
tail -f .sdlc-run/api.log .sdlc-run/web.log
```

### Stop (`./kill-sdlc.sh`)

```bash
# Stop API, Web, any active managed containers/ephemeral volumes, and Postgres (preserves DB data)
./kill-sdlc.sh

# Stop API, Web, and managed sandboxes, keep Postgres running
./kill-sdlc.sh --keep-db

# Stop everything AND wipe the Postgres pgdata volume (fresh DB reset)
./kill-sdlc.sh --wipe-db
```

Persistent per-project tool/package cache volumes (`sdlc-cache-<slug>`) are preserved across stops so `pnpm`/`npm`/`mise`/`nuget`/`cargo` installs remain fast.

---

## 4. Building & Smoke-Testing the Runtime Init Image

Whenever you modify `packages/worker-agent/` or `sandbox/`:

```bash
pnpm sandbox:build
pnpm sandbox:smoke
```

`pnpm sandbox:smoke` verifies injecting `sdlc-ai-runtime:local` into three stock upstream images (`mcr.microsoft.com/playwright:v1.62.1-noble`, `debian:bookworm-slim`, and `alpine:3.21`), testing `opencode`, `mise`, `CHROME_BIN`, `BASH_ENV` / `bash -lc` PATH preservation, Alpine native loader preservation, and missing-`git` fail-fast behavior. To also run a real `opencode` inference check inside smoke:

```bash
OPENCODE_API_KEY=... pnpm sandbox:smoke
```

---

## 5. Running the Full Test Suite

```bash
# Typecheck all packages + e2e
pnpm typecheck && pnpm exec tsc -p e2e/tsconfig.json --noEmit

# Unit & integration tests
pnpm --filter @sdlc-ai/shared test
pnpm --filter @sdlc-ai/worker-agent test
pnpm --filter @sdlc-ai/api test

# Production build
pnpm build

# End-to-end Playwright suite (boots an isolated sdlc_e2e DB + .sdlc-run/e2e-artifacts on ports 3100/4100 without touching your local sdlc DB or dev servers)
pnpm db:up && E2E_START_SERVER=true pnpm test:e2e
```

---

## 6. Troubleshooting

- **`401 Unauthorized` on GitHub / `Inspect Repo`:** Ensure the `GITHUB_TOKEN` saved in the project's Secrets (or passed when inspecting) is valid and has `repo` scope (`gh auth token` prints your active CLI token if logged in with `gh`).
- **`401 provider.auth` / LLM failure in `PLANNING` or `DEVELOPMENT`:** Confirm your `.env` (or per-project secret) has an active key for the provider matching `agent.models` (`provider/model`).
- **Docker container cannot reach API:** Confirm API is running on `PORT=4000` (`curl http://127.0.0.1:4000/api/health`) and Docker Desktop allows `host.docker.internal`.
- **Stale Postgres lock / messy dev state:** Run `./kill-sdlc.sh --wipe-db && ./start-sdlc.sh --seed` for a clean database.

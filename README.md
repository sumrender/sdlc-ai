# SDLC-AI

## 🎥 Demo

[▶️ **Watch the AI-powered SDLC demo**](https://drive.google.com/file/d/1M68KbXx7560ukndh5eSSoWD7BRFZ_DbY/view)

An AI-native, generic SDLC control plane: onboard any repository with zero `.sdlc/` files committed to the target repo, configure its components, runtime image/toolchains, sidecars, reviewers, and linear pipeline stages, and run tasks inside isolated Docker containers. An in-sandbox worker agent (`@sdlc-ai/worker-agent`) clones over a scoped Git proxy, invokes OpenCode over a scoped LLM proxy, verifies changes against supervised processes and tests, coordinates multi-reviewer sign-off, merges on human approval, and polls deployment targets.

See **[`LOCAL_SETUP.md`](LOCAL_SETUP.md)** for full environment configuration and local testing instructions.

## Layout

| Package | What |
| --- | --- |
| `apps/web` | TanStack Start + React 19 UI on **:3999** (dynamic Kanban board, Task detail workbench, Onboarding & Settings) |
| `apps/api` | Hono + Drizzle API on **:3998** (workflow engine, PG `LISTEN/NOTIFY` SSE, execution plane, Git/LLM egress proxies) |
| `packages/shared` | `ProjectConfigV3` Zod schemas, glob/DAG scope resolver, worker HTTP protocol, dynamic board/action helpers, starter templates |
| `packages/worker-agent` | In-sandbox runner executing git ops, `mise` preflight, sidecar waits, `OpenCodeHarness`, process supervision, and stages |
| `sandbox/` | Universal Alpine init-container runtime (`Dockerfile.runtime` + `bootstrap.sh`) and multi-distro `smoke.sh` |
| `e2e/` | Playwright E2E test suite verifying onboarding, dynamic Kanban boards, and full task lifecycle |

## Quick start

Prerequisites: **Docker Desktop**, **Node.js 22+**, **pnpm 9.15+**. See **[`LOCAL_SETUP.md`](LOCAL_SETUP.md)** for full `.env` documentation.

```sh
pnpm install
cp .env.example .env        # set SECRETS_ENCRYPTION_KEY + LLM key (or run with --fakes)

# Fast mode (scripted fakes, sample seeded data, no external keys required):
./start-sdlc.sh --fakes --seed

# Live Docker mode (builds sdlc-ai-runtime:local if needed, applies migrations, starts API + Web):
./start-sdlc.sh

# Stop API, Web, managed containers/ephemeral volumes, and Postgres cleanly:
./kill-sdlc.sh
```

`./start-sdlc.sh` starts Postgres on **:3997**, waits for readiness, runs idempotent `pnpm db:migrate`, starts `@sdlc-ai/api` on **:3998** and `@sdlc-ai/web` on **:3999**, and logs output under `.sdlc-run/`.

## Universal container runtime (no language flavors)

```sh
pnpm sandbox:build                        # builds sdlc-ai-runtime:local (~tiny Alpine init image)
OPENCODE_API_KEY=... pnpm sandbox:smoke   # verifies injection into Playwright Noble, Debian slim & Alpine 3.21
```

Worker runs execute in **any stock Linux Docker image** (`runtime.image`, defaulting to `mcr.microsoft.com/playwright:v1.62.1-noble`). At launch, `LocalDockerExecutor`:
1. Copies `sdlc-ai-runtime:local` into an ephemeral per-run volume mounted read-only at `/opt/sdlc-runtime` (alongside a persistent per-project `/cache` volume and optional `--network container:` sidecars).
2. Runs [`bootstrap.sh`](sandbox/bootstrap.sh) to wire the musl loader safely (without altering Alpine's native loader or polluting glibc), auto-detect `CHROME_BIN`, preserve `PATH`, and launch `@sdlc-ai/worker-agent`.
3. Runs fail-fast preflight checks (`git` + `runtime.requireBins`) and installs declared `runtime.toolchains` via `mise` into `/cache/mise`.

## Project config, encrypted secrets & scoped proxies

- Projects (`ProjectConfigV3` — VCS settings, runtime image/toolchains/sidecars, topological `components[]` DAG, `reviewers[]`, ordered `pipeline[]`, `deployTargets[]`) live in PostgreSQL and are entered manually as generic `ProjectConfigV3` JSON in `/projects/new` (using the copyable coding-agent config generator prompt + schema reference) and Project Settings. Each Task snapshots its project's config on Start so config edits never affect in-flight Tasks. *(TODO: Add a built-in Onboarding Agent later to inspect a repository and generate `ProjectConfigV3` automatically.)*
- Per-project credentials (`GITHUB_TOKEN`, deploy keys, and custom `${{ secrets.NAME }}` secrets) are AES-256-GCM encrypted in `project_secrets` using `SECRETS_ENCRYPTION_KEY`.
- **No raw GitHub or LLM keys enter containers:** Workers authenticate to `/internal/*` with short-lived HS256 Run JWTs; `/internal/proxy/git` restricts pushes strictly to `refs/heads/<task.branchName>` (never `main` or during read-only stages), and `/internal/proxy/llm` injects upstream provider keys and streams responses.

## Scripts

| Command | What |
| --- | --- |
| `./start-sdlc.sh [--fakes] [--seed]` | Start Postgres, run idempotent migrations, and launch API + Web |
| `./kill-sdlc.sh [--keep-db] [--wipe-db]` | Stop API, Web, managed containers/ephemeral volumes, and Postgres |
| `pnpm dev` | Web + API in watch mode (assumes Postgres is up) |
| `pnpm typecheck` / `pnpm build` | Typecheck and build all workspace packages |
| `pnpm sandbox:build` / `pnpm sandbox:smoke` | Build `sdlc-ai-runtime:local` and run multi-distro smoke checks |
| `pnpm test:e2e` | Run Playwright E2E suite (`E2E_START_SERVER=true` isolates DB `sdlc_e2e` & ports `3100`/`4100`) |
| `pnpm db:up` / `db:migrate` / `db:seed` / `db:seed:reset` / `db:generate` | Postgres lifecycle (safe additive `db:seed`; explicit `--reset` via `db:seed:reset`) |

## API

All routes are defined in `API_PATHS` ([`packages/shared/src/api.ts`](packages/shared/src/api.ts)). SSE at `GET /api/events?taskId=` streams persisted events (bridged across replicas via PostgreSQL `LISTEN/NOTIFY`) plus ephemeral `AGENT_OUTPUT` lines.

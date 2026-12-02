# How to Architect an AI-Native SDLC Control Plane (`sdlc-ai`)

> **The elevator pitch:** Most "AI coding" tools are thin CLI wrappers around an LLM loop running on your laptop. `sdlc-ai` is a **multi-project distributed control plane** that turns arbitrary GitHub repositories into deterministic, gated software delivery pipelines — running untrusted AI coding agents and full-stack Playwright E2E suites inside ephemeral, zero-secret sandboxes on either **local Docker** or **AWS ECS Fargate** with **zero `.sdlc/` files committed to the target repository**.

---

## 1. The Problem & Product Mental Model

### Why Autonomous Coding Is a Distributed Systems Problem (Not an LLM Wrapper)

If you give an LLM a GitHub PAT, an Anthropic/OpenAI key, and `bash` access on your host machine, three things go wrong immediately:

1. **Blast Radius & Prompt Injection:** Any code or issue body the agent reads can instruct it to `curl` your `GITHUB_TOKEN`, `OPENAI_API_KEY`, or push force-commits straight to `main`. Putting raw upstream credentials inside the sandbox is game over.
2. **Polyglot Environment Hell:** Target repositories need Node 22, Python/uv, Rust/Cargo, .NET, Playwright/Chromium, plus Postgres or Redis sidecars. Maintaining per-language Docker images (`node-playwright`, `rust-playwright`, `dotnet-postgres`, …) creates an N×M image matrix that rots every week.
3. **Long-Running Non-Determinism vs. Deterministic Delivery:** An LLM agent might run for 20 minutes, crash mid-run, get paused or steered by a human, fail a typecheck, or emit prose instead of structured JSON. Meanwhile, your engineering pipeline needs **deterministic stage gates**, **idempotent recovery across API restarts**, **live log/event streaming**, and **auditable artifacts** (videos, traces, diffs, logs).

`sdlc-ai` solves this by splitting the universe into two strict planes:
- **The Control Plane (`apps/api` + `apps/web` + PostgreSQL):** Owns state, stage transitions, encrypted secrets, GitHub PR/issue/merge API calls, and scoped egress proxies. It *never* runs untrusted repo code.
- **The Execution Plane (`LocalDockerExecutor` / `EcsExecutor` + `@sdlc-ai/worker-agent`):** Runs ephemeral Linux containers injected with a tiny Alpine runtime (`sdlc-ai-runtime`). Sandboxes hold *zero* GitHub or LLM credentials — only a short-lived HS256 Run JWT that expires in 1 hour.

```
Mental Model:
  "Control Plane = Air Traffic Control Tower (holds keys, radar, clearances)"
  "Sandbox Worker = Ephemeral Aircraft (flies one sortie with a 1-hour transponder token)"
```

---

### Core Domain Primitives

Grounded in [`docs/CONTEXT.md`](docs/CONTEXT.md), [`packages/shared/src/domain.ts`](packages/shared/src/domain.ts), and [`packages/shared/src/config.ts`](packages/shared/src/config.ts), every concept in `sdlc-ai` maps to a crisp primitive:

| Primitive | What It Represents in Code | Key Invariant |
| --- | --- | --- |
| **Project** | Target GitHub repo (`owner`, `repo`, `defaultBranch`), `ProjectConfigV3` manifest, `configHash`, `maxConcurrentTasks`, and `archivedAt`. | Zero config files committed to the target repo; manifest lives in Postgres `projects`. |
| **Task** | Unit of work (`title`, `description`, `branchName`, `pullRequestNumber`, `mergedCommitSha`, `configSnapshot`). | Snapshots `ProjectConfigV3` on **Start** so Settings edits never mutate in-flight Tasks. |
| **Plan** | Written implementation strategy produced by the `PLANNER` agent (`tasks.plan`). | Shown at Human Review and re-supplied to `DEVELOPER` on reject loops. |
| **Stage** | A step in `config.pipeline[]`. System bookends are `TODO` and `DONE`; configurable `StageKind`s are `PLANNING`, `DEVELOPMENT`, `VERIFY_COMPONENT`, `COMMAND_GATE`, `AGENT_REVIEW`, `HUMAN_REVIEW`, `DEPLOY`. | Only `WorkflowService` performs Transitions; the UI never mutates `stageId` directly. |
| **Status** | What is happening *within* the current Stage: `READY`, `RUNNING`, `PAUSED`, `WAITING`, `FAILED`, `COMPLETED`. | `WAITING` = blocked on human (`Question` or `Approval`); `PAUSED` = live agent suspended mid-run. |
| **Gate** | Condition required to exit a Stage (e.g., Plan exists, PR exists, `VERIFY_COMPONENT` / `COMMAND_GATE` passed, all `REVIEWER` runs settled, `Approval` is `APPROVED`). | Checks *completion*, except `VERIFY_COMPONENT` and `COMMAND_GATE` which require *passing* (exit `0`). |
| **Question** | Clarifying question (`text` + optional `options[]`) asked by `PLANNER` before emitting a Plan (`questions` table). | Transitions Task to `WAITING`; answering transitions back to `RUNNING` and spawns a fresh `PLANNER` run with the answer. |
| **Approval** | Human `APPROVED` / `REJECTED` decision (`approvals` table) at `PLANNING` (if `requireApproval: true`) or `HUMAN_REVIEW`. | Only a human can create/decide an Approval; in `HUMAN_REVIEW`, `APPROVED` triggers GitHub squash-merge (`allowMerge`). |
| **Agent Run** | One LLM-backed execution (`PLANNER`, `DEVELOPER`, `REVIEWER`, `TEST_WRITER`) inside a Sandbox (`agent_runs`). | Lifecycle: `QUEUED` → `RUNNING` / `PAUSED` → `COMPLETED` / `FAILED` / `TIMED_OUT` / `CANCELLED`. |
| **Test Run** | One deterministic execution (`VERIFY` or `COMMAND_GATE`) inside a Sandbox (`test_runs`). | No LLM involved (except optional `TEST_WRITER` pre-step when coverage is missing). |
| **Review** | One `REVIEWER`'s structured judgement (`verdict`: `PASS`/`REJECT`, `findings[]` with `severity`, `file`, `line`). | Multiple reviewers run in parallel; humans can accept, reject, edit, or send back individual reviews. |
| **Artifact** | Stored output (`LOG`, `PLAN`, `REPORT`, `TRACE`, `VIDEO`, `SCREENSHOT`, `DIFF`) in `artifacts` + FS/S3. | Uploaded via `/internal/runs/:runId/artifacts` or flushed from API log buffers. |
| **Event** | Immutable audit record (`events` table) + live SSE message (`TASK_STAGE_CHANGED`, `AGENT_RUN_STARTED`, etc.). | Persisted in Postgres and fanned out across replicas via `PG LISTEN/NOTIFY`. |

---

## 2. 30,000-Foot High-Level Architecture

At 30,000 feet, `sdlc-ai` is a **three-plane architecture** bridged by a single shared contract package (`@sdlc-ai/shared`):

```mermaid
flowchart TB
    Browser["Browser SPA\n(React 19 + TanStack Query + EventSource SSE)"]

    subgraph Ingress["Web & Ingress Layer"]
        Web["Web UI Server\n(apps/web/server.mjs :3999\nor Vite dev :3999)"]
        ALB["AWS ALB / Reverse Proxy\n(Blocks /internal/* -> 403)"]
    end

    subgraph ControlPlane["Control Plane (apps/api :3998)"]
        API["Hono HTTP & SSE API\n(app.ts, tasks.ts, projects.ts, events.ts)"]
        WF["WorkflowService\n(Linear State Machine + Reconciler + Deploy Poller)"]
        Reg["ProjectRegistry & SecretCrypto\n(AES-256-GCM decrypt + cache)"]
        Internal["Internal Worker Gateway\n(/internal/runs/* + /internal/proxy/*)"]
    end

    subgraph DataLayer["State & Artifacts"]
        PG["PostgreSQL 16\n(13 Drizzle tables + LISTEN/NOTIFY sdlc_events)"]
        Store["ArtifactStore\n(LocalFs ./artifacts or AWS S3)"]
    end

    subgraph ExecPlane["Execution Plane (ports.ts + factory.ts)"]
        Docker["LocalDockerExecutor\n(docker run + ephemeral sdlc-rt-* vol)"]
        ECS["EcsExecutor\n(ECS RunTask + Fargate sizing + EFS)"]
    end

    subgraph Sandbox["Ephemeral Sandbox (Any Linux Image + /opt/sdlc-runtime:ro)"]
        Init["Init Container\n(sdlc-ai-runtime Alpine -> cp to /opt/sdlc-runtime)"]
        Worker["@sdlc-ai/worker-agent\n(preflight + git + OpenCodeHarness + Playwright)"]
        Sidecars["Sidecar Containers\n(postgres, redis on 127.0.0.1)"]
        Cache["Persistent /cache\n(sdlc-cache-slug vol or EFS Access Point)"]
    end

    subgraph External["External Upstream Providers"]
        GitHub["GitHub API & Smart HTTP\n(github.com)"]
        LLM["LLM Providers\n(OpenCode Zen, Anthropic, OpenAI, Google, Ollama)"]
        Deploy["Deploy Targets\n(Cloudflare, Render, GH Actions, HTTP Health)"]
    end

    Browser -->|"HTTP + SSE (/api/*)"| ALB
    ALB -->|"/* (SSR + assets)"| Web
    ALB -->|"/api/* (SSE X-Accel-Buffering: no)"| API
    Web -.->|"VITE_BE_ORIGIN=/api"| Browser

    API --> WF
    WF --> Reg
    WF --> PG
    WF --> Store
    API -->|"LISTEN/NOTIFY + streamSSE"| PG
    WF -->|"launch / inspect / stop"| Docker
    WF -->|"launch / inspect / stop"| ECS

    Docker --> Init
    ECS --> Init
    Init -->|"mounts /opt/sdlc-runtime:ro"| Worker
    Worker <-->|"127.0.0.1 + /etc/hosts"| Sidecars
    Worker <-->|"flock /cache/.mise.lock"| Cache

    Worker -->|"Run JWT: spec, logs, artifacts, complete, control"| Internal
    Worker -->|"Run JWT: git clone/push (single branch)"| Internal
    Worker -->|"Run JWT: LLM inference"| Internal
    Internal --> Store
    Internal --> WF

    Internal -->|"Injects decrypted GITHUB_TOKEN"| GitHub
    Internal -->|"Injects API key + taps usage"| LLM
    WF -->|"PRs, Issues, Squash Merge"| GitHub
    WF -->|"5s Deployment Poller"| Deploy
```

### Monorepo Layout

| Package / Folder | Role | Key Technologies & Entrypoints |
| --- | --- | --- |
| [`apps/web`](apps/web) | Frontend SSR & SPA workbench | TanStack Start, React 19, React Query, Tailwind, [`server.mjs`](apps/web/server.mjs) (`:3999`), [`vite.config.ts`](apps/web/vite.config.ts) |
| [`apps/api`](apps/api) | Control Plane API & orchestration engine | Hono, `@hono/node-server` (`:3998`), Drizzle ORM, `postgres` driver, [`src/index.ts`](apps/api/src/index.ts), [`src/pipeline/workflow.ts`](apps/api/src/pipeline/workflow.ts) |
| [`packages/shared`](packages/shared) | Single source of truth for schemas & pure logic | Zod (`ProjectConfigV3Schema`, `RunSpecSchema`), DAG/glob scope resolver ([`scope.ts`](packages/shared/src/scope.ts)), [`board.ts`](packages/shared/src/board.ts), [`actions.ts`](packages/shared/src/actions.ts), [`api.ts`](packages/shared/src/api.ts) |
| [`packages/worker-agent`](packages/worker-agent) | In-sandbox runner executable | Node 22 bundled to `worker-agent.mjs`, [`src/index.ts`](packages/worker-agent/src/index.ts), [`preflight.ts`](packages/worker-agent/src/preflight.ts), [`harness/opencode.ts`](packages/worker-agent/src/harness/opencode.ts), [`process-supervisor.ts`](packages/worker-agent/src/process-supervisor.ts) |
| [`sandbox/`](sandbox) | Universal Alpine init-container runtime | [`Dockerfile.runtime`](sandbox/Dockerfile.runtime), [`bootstrap.sh`](sandbox/bootstrap.sh), [`build.mjs`](sandbox/build.mjs), [`smoke.sh`](sandbox/smoke.sh) |
| [`docker/`](docker) | Production container images for AWS ECS | [`Dockerfile.api`](docker/Dockerfile.api) (`tini` + `node --import tsx` + RDS CA bundle), [`Dockerfile.web`](docker/Dockerfile.web) (`node server.mjs`) |
| [`infra/terraform/`](infra/terraform) | Complete AWS ECS Fargate IaC | VPC, ALB, ACM, ECR, ECS, Cloud Map, RDS PG 16, EFS, S3, SSM, IAM, CloudWatch |
| [`scripts/`](scripts) | AWS lifecycle & local bootstrap scripts | [`aws-deploy.sh`](scripts/aws-deploy.sh), [`aws-destroy.sh`](scripts/aws-destroy.sh), root [`start-sdlc.sh`](start-sdlc.sh), `kill-sdlc.sh` |
| `e2e/` | End-to-end verification suite | Playwright E2E tests running against isolated `sdlc_e2e` DB & ports `3100`/`4100` |

---

## 3. Component-by-Component Deep Dive

### A. Web UI (`apps/web`)

The Web UI is a **TanStack Start + React 19 + TanStack Query** application ([`apps/web/src/router.tsx`](apps/web/src/router.tsx), [`apps/web/src/routes/__root.tsx`](apps/web/src/routes/__root.tsx)).

- **Zero-Polling Live State:** Pages like the project Kanban board ([`projects.$slug.index.tsx`](apps/web/src/routes/projects.$slug.index.tsx)) and Task detail workbench ([`tasks.$id.tsx`](apps/web/src/routes/tasks.$id.tsx)) open an `EventSource` connection to `/events?projectId=...` or `/events?taskId=...` via `api.eventsUrl(...)` ([`apps/web/src/lib/api.ts`](apps/web/src/lib/api.ts)). Persisted domain events trigger React Query cache invalidations/updates, while ephemeral `agent_output` and `agent_usage` SSE frames stream live terminal lines and token counters directly into the UI.
- **Dynamic Kanban Columns:** Columns are *not* hardcoded. [`buildBoardColumns()`](packages/shared/src/board.ts#L45-L101) builds `TODO` + every `stage` in `project.config.pipeline` + any auto-synthesized `archived: true` orphaned columns (for tasks whose `stageId` was removed after they started) + `DONE`.
- **Production vs. Local Serving & The `VITE_BE_ORIGIN=/api` Trick:**
  - **Locally:** [`start-sdlc.sh`](start-sdlc.sh#L174-L175) runs `vite dev --port 3999` with `VITE_BE_ORIGIN="http://127.0.0.1:3998"`. The browser hits `localhost:3999` for UI and `127.0.0.1:3998` for API (allowed by CORS `CONTROL_PLANE_URL`).
  - **In Production (ECS):** [`docker/Dockerfile.web`](docker/Dockerfile.web#L8-L9) builds the client bundle with `ARG VITE_BE_ORIGIN=/api`. In [`apps/web/src/lib/api.ts`](apps/web/src/lib/api.ts#L145-L250), `BE_ORIGIN` becomes `"/api"`, so all browser REST + SSE calls go to the **same origin** (`https://app.example.com/api/...`). The AWS ALB routes `/api/*` to the API target group (`:3998`) and everything else (`/*`) to [`apps/web/server.mjs`](apps/web/server.mjs) (`:3999`) — a zero-dependency Node HTTP server that serves `/healthz`, immutable `/assets/*`, and delegates SSR routes to TanStack Start's `dist/server/server.js`. Result: **no cross-origin cookies/CORS headaches in production**, and [`apps/api/src/routes/app.ts`](apps/api/src/routes/app.ts#L168-L169) mounts `apiRouter` at both `/api` and `/` so both direct `:3998` and ALB `/api/*` paths work identically.

---

### B. Control Plane API (`apps/api`)

Built with **Hono**, **Drizzle ORM**, and **`postgres` (postgres.js)** on port `3998` ([`apps/api/src/index.ts`](apps/api/src/index.ts)):

1. **Advisory-Locked Startup Migrations (`apps/api/src/db/index.ts`):**
   Before binding HTTP or starting background loops, `runMigrations()` opens a dedicated single-connection client and acquires `SELECT pg_advisory_lock(73420911)` before calling Drizzle `migrate()`. Even if multiple API instances boot simultaneously during a rolling deploy, DDL migrations never race.
2. **`WorkflowService` — Deterministic State Machine (`apps/api/src/pipeline/workflow.ts`):**
   - **Per-Task Serialized Chains:** `withTaskChain(taskId, fn)` chains async mutations per `taskId` inside an in-memory promise queue, paired with Postgres row-level `SELECT ... FOR UPDATE` and `acquireTaskLock(tx, taskId)` inside transactions.
   - **Global Start Lock & Concurrency Caps:** `start(taskId)` acquires `pg_advisory_xact_lock(424242)` to atomically check both per-project `project.maxConcurrentTasks` (default `3`) and host-wide `MAX_GLOBAL_CONCURRENT_TASKS` (default `4`), snapshot `project.config` onto `tasks.configSnapshot`, optionally create a GitHub issue, and launch the first stage.
   - **Configurable Linear Pipeline + Reject Loops:**
     `TODO` → `PLANNING` → `DEVELOPMENT` → `VERIFY_COMPONENT` / `COMMAND_GATE` → `AGENT_REVIEW` → `HUMAN_REVIEW` → `DEPLOY` → `DONE`.
     Verification/gate stages support `onFailure: "reject_to_dev" | "fail"` bounded by `maxRejectLoops`; `AGENT_REVIEW` settles all parallel reviewers atomically via `evaluateAgentReviewSettlement()` and supports `onReject: "human_review" | "reject_to_dev" | "fail"`.
3. **`ProjectRegistry` & `SecretCrypto` (`project-registry.ts`, `crypto/secrets.ts`):**
   - Secrets (`GITHUB_TOKEN`, `RENDER_API_KEY`, `CF_API_TOKEN`, custom `${{ secrets.NAME }}`) are encrypted at rest in `project_secrets` using **AES-256-GCM** (`v1:<iv_b64>:<tag_b64>:<cipher_b64>`) keyed by `SECRETS_ENCRYPTION_KEY` (with `SECRETS_ENCRYPTION_KEY_PREVIOUS` fallback for zero-downtime key rotation).
   - `ProjectRegistry` caches hydrated `ProjectRuntime` objects keyed by a SHA-256 `configSignature` computed over `configHash`, repo coords, and sorted secret ciphertexts — so secret or config edits automatically bust the cache.
4. **`EventBus` via PG `LISTEN/NOTIFY` + SSE (`apps/api/src/events/bus.ts`, `routes/events.ts`):**
   - Durable domain events insert into `events` and publish to Postgres channel `sdlc_events`.
   - **7,500-Byte `NOTIFY` Guardrail:** PostgreSQL `NOTIFY` hard-fails at 8,000 bytes. `serializeForNotify()` enforces a strict `MAX_PG_NOTIFY_BYTES = 7500` budget: for `agent_output` lines it binary-searches a UTF-8 + surrogate-pair-safe prefix with `"… [truncated]"`; for oversized domain events it compacts `payload` to `{ _truncated: true, keys }`.
   - `GET /api/events` sets `X-Accel-Buffering: no` (preventing proxy/ALB buffering), streams `ready`, `event`, `agent_output`, `agent_usage`, and 15-second `ping` keepalives.
5. **Reconciler & Deployment Poller (`apps/api/src/index.ts`, `workflow.ts`):**
   - `reconcileTicker` (every `10_000 ms`) runs `reconcileActiveRuns()`: enforces `MAX_PAUSED_RUN_MIN` (default `30m`), detects runs whose `executionRef` is `MISSING` or `EXITED` without a `/complete` callback after `reconcileGraceMs` (`15s` local / `45s` ECS), settles them as `FAILED`, and cleans up containers.
   - `deployTicker` (every `5_000 ms`) runs `pollDeployments()`: polls `cloudflare-worker`, `render`, `github-actions`, or `http-health` targets (rate-limited at `MIN_POLL_INTERVAL_MS = 3_000 ms` per deployment, 15-minute `TIMEOUTS.DEPLOYMENT`) until all targets are `LIVE`, then transitions the Task to `DONE` (`COMPLETED`).

---

### C. Shared Contract (`packages/shared`)

`packages/shared` guarantees zero contract drift between Browser, API, and Worker:

- **`ProjectConfigV3Schema` ([`config.ts`](packages/shared/src/config.ts)):** Discriminated union for `pipeline[]` stages, `components[]` with `dependsOn` cycle detection (`findComponentCycle()`), `runtime` (`image`, `toolchains`, `requireBins`, `resources`, `sidecars`), `agent` (`models`, `providers`, `timeoutMin`), `reviewers[]`, `deployTargets[]`, and `${{ secrets.NAME }}` template extractors/resolvers.
- **DAG & Glob Scope Resolver ([`scope.ts`](packages/shared/src/scope.ts)):**
  - `topologicalSortComponents()` uses **Kahn's algorithm** so upstream dependencies are always built/set up before dependents.
  - `affectedComponents(config, changedFiles)` strips `ignorePaths`, expands to all components if any `globalPaths` (`package.json`, `pnpm-lock.yaml`, etc.) changed, otherwise matches `component.paths` with a zero-dependency POSIX glob compiler (`**`, `*`, `?`, `{a,b}`) and propagates transitively along reverse `dependsOn` edges. `applicableReviewers()` uses this to skip irrelevant reviewers.
- **Dynamic Board & Action Helpers ([`board.ts`](packages/shared/src/board.ts), [`actions.ts`](packages/shared/src/actions.ts)):** `availableActions(task, detail)` is shared by both UI buttons and API guards so the UI never offers an illegal transition (`start`, `retry`, `retryWithNewBranch`, `pause`, `resume`, `steer`, `sendBack`, `answerQuestion`, `approve`, `reject`, `merge`, `delete`).
- **Worker HTTP Protocol ([`worker-protocol.ts`](packages/shared/src/worker-protocol.ts)):** Strict Zod contracts for `RunSpecSchema` (including stage-to-runKind invariants), `WorkerLogBatchSchema`, `WorkerCompletePayloadSchema`, `WorkerControlResponseSchema`, and `WorkerStateReportSchema`.

---

### D. Zero-Secrets-in-Sandbox Security Model

This is the centerpiece security architecture of `sdlc-ai`: **neither GitHub tokens, nor LLM provider keys, nor deploy keys ever cross the container boundary.**

```mermaid
flowchart LR
    subgraph Sandbox["Untrusted Sandbox Container"]
        Env["Env:\nSDLC_RUN_SPEC_URL\nSDLC_RUN_TOKEN (HS256 JWT, 1h TTL)\nNon-sensitive resolvedSecrets only"]
        Git["git clone / push"]
        OC["OpenCode CLI\n(apiKey = SDLC_RUN_TOKEN)"]
    end

    subgraph Perimeter["Edge & API Perimeter"]
        ALB["ALB Rule Priority 10:\n/internal/* -> 403 Forbidden"]
        HeaderGuard["Hono Middleware:\nReject if x-amzn-trace-id\nor x-forwarded-for present"]
        Auth["verifyRunToken()\nHS256 + timingSafeEqual + scopes"]
    end

    subgraph Proxies["Control Plane Scoped Proxies"]
        GitProxy["/internal/proxy/git/:projectId/*\n- Verify git:read / git:push\n- Parse pkt-line refs\n- Only refs/heads/<allowedBranch>\n- Block ref deletion & 32 MiB cap"]
        LlmProxy["/internal/proxy/llm/:provider/*\n- Verify llm scope\n- Strip worker auth headers\n- Inject real provider key\n- tapLlmUsageStream()"]
    end

    Git -->|"Basic x-access-token:<RunJWT>"| HeaderGuard
    OC -->|"Bearer / x-api-key: <RunJWT>"| HeaderGuard
    ALB -.->|"External internet blocked"| HeaderGuard
    HeaderGuard --> Auth
    Auth --> GitProxy
    Auth --> LlmProxy
    GitProxy -->|"Basic x-access-token:<GITHUB_TOKEN>"| GH["github.com"]
    LlmProxy -->|"Real API Key"| Providers["Anthropic / OpenAI / Google / OpenCode"]
```

Four interlocking layers enforce zero-trust isolation:

1. **Least-Privilege Run JWTs ([`run-tokens.ts`](apps/api/src/execution/run-tokens.ts)):**
   - Signed with HS256 (`RUN_TOKEN_SECRET`, or HMAC-SHA256 subkey derived from `SECRETS_ENCRYPTION_KEY`), 1-hour default TTL.
   - `scopesForStage()` + `mintRunTokenForStage()` enforce least privilege:
     - `PLANNING` and `AGENT_REVIEW` get `spec`, `logs`, `artifacts`, `complete`, `control`, `git:read`, `llm` — **explicitly forbidden from ever minting `git:push`**.
     - `DEVELOPMENT` (and `TEST_WRITER` in `VERIFY_COMPONENT`) get `git:push` *and* must bind a non-empty `allowedBranch`.
     - `VERIFY` and `COMMAND_GATE` get deterministic scopes only (`spec`, `logs`, `artifacts`, `complete`, `git:read`) — no `llm`, no `git:push`.
2. **Secret Allow-Listing ([`workflow.ts`](apps/api/src/pipeline/workflow.ts#L106-L185)):**
   - `buildWorkerResolvedSecrets()` filters `project_secrets` so only `${{ secrets.* }}` explicitly referenced by `runtime.env`, `globalSetup`, `sidecars`, `components.*`, or `commandGate` are sent to the sandbox — and explicitly blocks `FORBIDDEN_WORKER_SECRET_NAMES` (`GITHUB_TOKEN`, `GH_TOKEN`, `RENDER_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CF_API_TOKEN`, and all LLM keys).
   - `LogBatcher`, `OpenCodeHarness`, and `/internal/runs/:runId/logs` all run `redactSecrets()` to scrub both `runToken` and `resolvedSecrets` from logs and error messages.
3. **Scoped Git Smart HTTP Proxy (`ALL /internal/proxy/git/:projectId/*` in [`internal.ts`](apps/api/src/routes/internal.ts#L730-L913)):**
   - Rejects path traversal, encoded delimiters (`%2f`, `%5c`, etc.), unexpected query params, and repo mismatches (`owner/repo.git`).
   - Enforces a **32 MiB** (`32 * 1024 * 1024`) request body cap (including gzipped `git-receive-pack` decompression bomb protection via `zlib.gunzipSync(..., { maxOutputLength })`).
   - On `git-receive-pack` (`POST`), [`parseGitReceivePackRefs()`](apps/api/src/routes/internal.ts#L83-L130) parses the Git **pkt-line** protocol up to the `0000` flush packet and asserts:
     - Every ref update targets **strictly** `refs/heads/${claims.allowedBranch}` (never `main`, never another task's branch).
     - No ref deletion (`/^0+$/.test(newSha)` is rejected with `403`).
   - Disables HTTP redirects (`redirect: "manual"`, rejecting `3xx`) so GitHub auth headers can never leak via redirect.
4. **Scoped LLM Egress Proxy + Usage Tap (`ALL /internal/proxy/llm/:provider/*` in [`internal.ts`](apps/api/src/routes/internal.ts#L916-L1048), [`llm-usage-tap.ts`](apps/api/src/routes/llm-usage-tap.ts)):**
   - Strips incoming `authorization`, `x-api-key`, `x-goog-api-key`, `cookie`, and `?key=<runJwt>`, then injects the real provider key from `project_secrets` or host env fallbacks (`OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`).
   - Wraps the response stream in [`tapLlmUsageStream()`](apps/api/src/routes/llm-usage-tap.ts#L158-L327) — a zero-copy pass-through `ReadableStream` that handles plain JSON, SSE streams, and gzipped responses to record ground-truth `proxyInputTokens` / `proxyOutputTokens` / `proxyReasoningTokens` / cache tokens in `agent_runs` without buffering or slowing down streaming.
5. **Perimeter Blocking (`alb.tf` + `app.ts`):**
   - In AWS, ALB listener rule priority `10` returns a fixed `403` for `/internal` and `/internal/*`.
   - As defense-in-depth, [`app.ts`](apps/api/src/routes/app.ts#L119-L124) rejects any `/internal/*` request carrying `x-amzn-trace-id` or `x-forwarded-for`, ensuring workers can only reach `/internal/*` directly over the private VPC (`http://api.sdlc.internal:3998`) or local Docker bridge (`http://host.docker.internal:3998`).

---

### E. Universal Init-Container Runtime (`sandbox/`)

Instead of maintaining separate Dockerfiles for Node, Python, Go, Rust, or .NET, `sdlc-ai` compiles **one tiny Alpine init image** (`sdlc-ai-runtime`, built by [`sandbox/Dockerfile.runtime`](sandbox/Dockerfile.runtime) + [`sandbox/build.mjs`](sandbox/build.mjs)) and injects it read-only at `/opt/sdlc-runtime` into **any stock Linux image** (`mcr.microsoft.com/playwright:v1.62.1-noble`, `debian:bookworm-slim`, `alpine:3.21`, etc.).

Inside `/opt/sdlc-runtime`:
- `bin/opencode` (ELF binary from `ghcr.io/anomalyco/opencode:2.0.8`)
- `bin/mise` (musl static-ish binary for on-demand polyglot toolchains)
- `bin/bash` (Alpine bash fallback when a minimal image lacks bash)
- `internal/node` (Node 22 musl binary — kept out of `PATH` under `internal/` so the target image's own `/usr/bin/node` remains primary!)
- `worker-agent.mjs` (bundled `@sdlc-ai/worker-agent`)
- `musl/ld-musl-<arch>.so.1` + `musl/lib/{libstdc++.so.6,libgcc_s.so.1,libreadline.so.8,libncursesw.so.6}`

**How [`sandbox/bootstrap.sh`](sandbox/bootstrap.sh) makes musl binaries run cleanly inside glibc (Ubuntu/Debian) AND musl (Alpine) images:**
1. **Safe `ld-musl` Wiring:** Checks if `/lib/ld-musl-${ARCH}.so.1` already exists.
   - On **glibc distros** (no musl loader): symlinks `/lib/ld-musl-${ARCH}.so.1 -> /opt/sdlc-runtime/musl/ld-musl-${ARCH}.so.1` and writes `/opt/sdlc-runtime/musl/lib` into `/etc/ld-musl-${ARCH}.path`. **Zero glibc files are touched** (`ld-linux` is untouched).
   - On **Alpine** (native musl loader already exists): *never* overwrites `/lib/ld-musl-*.so.1`; appends `/opt/sdlc-runtime/musl/lib` to `/etc/ld-musl-${ARCH}.path` (and `/etc/ld-musl-${ARCH}.d/sdlc-runtime.path`).
2. **EFS Cache Symlink (`SDLC_CACHE_ROOT`):** In Fargate, EFS is mounted at `/mnt/sdlc-cache` and `SDLC_CACHE_ROOT=/mnt/sdlc-cache/<projectSlug>`. `bootstrap.sh` validates the path (no `..`), creates it, and symlinks `/cache -> $SDLC_CACHE_ROOT` so all tool caches (`MISE_DATA_DIR=/cache/mise`, `pnpm_config_store_dir=/cache/pnpm`, `npm_config_cache=/cache/npm`, `CARGO_HOME=/cache/cargo`, `UV_CACHE_DIR=/cache/uv`, `NUGET_PACKAGES=/cache/nuget`, `GOPATH=/cache/go`, `BUNDLE_PATH=/cache/bundle`) work identically to local Docker's `-v sdlc-cache-<slug>:/cache`.
3. **Sidecar DNS Parity (`SDLC_SIDECAR_HOSTS`):** On Fargate `awsvpc`, containers in a task share `127.0.0.1` but ECS doesn't support `--add-host`. `bootstrap.sh` appends `127.0.0.1 <host>` lines to `/etc/hosts` so `postgres:5432` or `redis:6379` resolve identically to Docker's `--add-host=<name>:127.0.0.1`.
4. **Chromium `/dev/shm` Wrapper (`CHROME_BIN`):** AWS Fargate caps `/dev/shm` at 64 MiB (which crashes Chromium on heavy pages). `bootstrap.sh` auto-detects `/ms-playwright/chromium-*/chrome-linux*/chrome` and generates `/tmp/sdlc-chrome` wrapping it with `--no-sandbox --disable-dev-shm-usage "$@"`, exporting `CHROME_BIN=/tmp/sdlc-chrome`.
5. **`PATH` & Non-Interactive Shell Preservation:** Appends `/opt/sdlc-runtime/bin` **strictly last** on `PATH` (so image-native `bash`/`node` always win), writes `/tmp/sdlc-runtime-env.sh`, and sets `BASH_ENV=/tmp/sdlc-bash-env.sh` + `/etc/profile.d/99-sdlc-runtime.sh` so `bash -lc` and child subshells retain `PATH`, `CHROME_BIN`, and `mise` shims even if `PATH` is reset.

---

### F. In-Sandbox Worker Agent (`packages/worker-agent`)

[`packages/worker-agent/src/index.ts`](packages/worker-agent/src/index.ts) orchestrates the sandbox lifecycle from boot to exit:

1. **Boot & `fetchRunSpec` ([`client.ts`](packages/worker-agent/src/client.ts#L38-L77)):** Reads `SDLC_RUN_SPEC_URL` + `SDLC_RUN_TOKEN`, fetches `RunSpec` with **6 attempts** and exponential backoff (`500ms, 1s, 2s, 4s, 8s`) on network/5xx errors (failing fast on 4xx). Starts `LogBatcher` (flushes every `500ms` or `50` lines, redacting secrets).
2. **Fail-Fast Preflight ([`preflight.ts`](packages/worker-agent/src/preflight.ts)):**
   - Asserts `git` is on `PATH`.
   - Renders `runtime.toolchains` to `/tmp/sdlc-mise.toml` and runs `mise install --yes` — **serialized with `flock /cache/.mise.lock`** so concurrent Fargate workers sharing an EFS `/cache` never corrupt partial toolchain downloads! Updates `PATH` (mise tools first, `/opt/sdlc-runtime/bin` last) and writes `/tmp/sdlc-mise-env.sh`.
   - Verifies every binary in `runtime.requireBins`.
3. **Sidecar Readiness ([`sidecars.ts`](packages/worker-agent/src/sidecars.ts)):** Polls TCP connect on `127.0.0.1:<port>` for each sidecar port and runs optional `readyCmd` until `readyTimeoutSec`.
4. **Repo Checkout & Topological Setup:** Calls `setupRepo()` against `gitProxyUrl` (`default` branch for `PLANNING`, task `branchName` for all other stages), then runs `globalSetup` + `component.setup[]` in topological dependency order (memoized via SHA-256 `/tmp/.sdlc-setup-hash`).
5. **Stage Execution & `OpenCodeHarness` ([`harness/opencode.ts`](packages/worker-agent/src/harness/opencode.ts)):**
   - Writes an ephemeral `OPENCODE_CONFIG` pointing every provider's `baseURL` to `${llmProxyUrl}/${provider}` with `apiKey: runToken` (plus `OPENCODE_DISABLE_MODELS_FETCH=1`).
   - Generates `.opencode/agent/sdlc-*.md` with strict permissions: `read-only` (denies `edit`, `webfetch`, allows only `git status/log/diff/show` & read commands) for `PLANNER`/`REVIEWER`, and `full` (denies `git commit/push/remote/config` so the worker controls commits) for `DEVELOPER`/`TEST_WRITER`. Cleans up untracked `.opencode/` files in `finally`.
   - Streams `opencode run --standalone --format json`, deduplicating incremental text/reasoning part snapshots and extracting per-step token usage.
6. **Live Control Polling ([`control.ts`](packages/worker-agent/src/control.ts)):** `RunControlMonitor` polls `GET /control` every `1500ms` (`1000ms` while paused) and reports `POST /state` every `3000ms` when usage is dirty or command acks change. On `PAUSE`, `STEER`, or `PAUSE_AND_STEER`, it aborts the current `AbortController` segment, waits in `waitWhilePaused()` (up to `maxIdlePauseMs = 30m`), and resumes `opencode --session <sessionId>` (with automatic fallback to a fresh context prompt built from `git status/diff` + output tail if `--session` resume fails).
7. **Process Supervision & Playwright Artifacts ([`process-supervisor.ts`](packages/worker-agent/src/process-supervisor.ts), [`adapters/playwright.ts`](packages/worker-agent/src/adapters/playwright.ts)):**
   - Runs `verify.prepare[]`, spawns `verify.processes[]` in **detached process groups** (`detached: true`, stripping `CI=1` so dev servers behave normally), polls `readyUrl`/`readyCmd`, executes Playwright with `--reporter=list,json`, uploads `test-results` / `playwright-report` / `.webm` videos / `.zip` traces / `.png` screenshots + failed process logs via multipart `POST /internal/runs/:runId/artifacts`, and terminates process groups via `-pid` `SIGTERM` → 3s → `SIGKILL`.
8. **Completion:** Flushes `LogBatcher` and posts `WorkerCompletePayload` (`COMPLETE_MAX_ATTEMPTS = 3`) to `/internal/runs/:runId/complete`.

---

### G. Storage & Database Schema (`apps/api/src/db/schema.ts`, `artifacts/store.ts`)

PostgreSQL 16 holds 13 canonical Drizzle tables in [`apps/api/src/db/schema.ts`](apps/api/src/db/schema.ts):

| Table | Purpose & Key Columns / Indexes |
| --- | --- |
| `projects` | `slug` (unique), `owner`, `repo`, `defaultBranch`, `config` (`ProjectConfigV3` JSONB), `configHash`, `maxConcurrentTasks`, `archivedAt`. |
| `project_secrets` | Per-project AES-256-GCM secrets (`name`, `ciphertext`, `hint`); unique on `(projectId, name)`. |
| `tasks` | Central entity: `stageId`, `stageKind`, `stageVisit`, `status`, `rejectCounts`, `plan`, `branchName`, `pullRequestNumber`, `mergedCommitSha`, `pendingFeedback`, `configHash`, `configSnapshot`. Partial unique indexes on `(projectId, pullRequestNumber)` and `(projectId, branchName)` enforce exclusive PR/branch ownership per project. |
| `agent_runs` | LLM runs (`agent`, `reviewerId`, `componentId`, `status`, `controlState`, `pausedAt`, `totalPausedMs`, `attempt`, `opencodeSessionId`, `model`, `executionRef`, self-reported tokens + `proxy*Tokens`, `costUsd`, `pricingTier`). |
| `agent_run_commands` | Ordered operator control queue (`seq`, `kind`: `PAUSE`/`RESUME`/`STEER`/`PAUSE_AND_STEER`, `message`, `status`: `PENDING`/`ACKED`/`APPLIED`/`SUPERSEDED`). |
| `test_runs` | Deterministic verification/gate runs (`componentId`, `command`, `status`, `attempt`, `executionRef`, `exitCode`, `passed`, `failed`, `skipped`, `durationMs`, `summaryMarkdown`, `coverageChecked`, `generatedSpecPath`). |
| `questions` | Planner clarifications (`stageId`, `stageVisit`, `agentRunId`, `text`, `options`, `status`, `answer`). |
| `reviews` | Agent reviewer outputs (`reviewerId`, `verdict`, `findings[]`, plus human moderation fields `humanDecision`, `humanComment`, `humanEdited`, `originalVerdict`, `originalFindings`). |
| `approvals` | Human gates (`stageId`, `stageVisit`, `status`: `PENDING`/`APPROVED`/`REJECTED`, `feedback`). |
| `deployments` | Post-merge target polling (`targetId`, `componentId`, `provider`, `commitSha`, `providerRef`, `status`, `url`, `lastPolledAt`). |
| `artifacts` | Metadata pointer (`type`, `name`, `storageKey`, `contentType`, `sizeBytes`) linked to `agentRunId` or `testRunId`. |
| `events` | Immutable audit log (`taskId`, `type`, `payload` JSONB, `createdAt`). |
| `ecs_task_definitions` | Cache-aside registry mapping `shapeHash` (PK) → ECS `family` + `arn`. |

**Artifact Storage ([`apps/api/src/artifacts/store.ts`](apps/api/src/artifacts/store.ts)):**
- **`LocalFsArtifactStore`:** Writes files atomically (`.tmp/<uuid>.tmp` → `fs.rename`) under `ARTIFACTS_DIR` with sidecar `.meta/<key>.json` metadata, strict POSIX relative key validation (`..` / `.meta` / `.tmp` forbidden), and segment-boundary `deletePrefix()`.
- **`S3ArtifactStore`:** Activated automatically when `S3_ARTIFACTS_BUCKET` is set. Uses AWS SDK v3 (`PutObjectCommand`, `GetObjectCommand`, paginated `ListObjectsV2Command` + `DeleteObjectsCommand` in batches of 1,000), backed by a private encrypted S3 bucket with a 30-day lifecycle expiration rule (`s3.tf`).

---

## 4. Follow a Task End-to-End ("Life of a Request")

Let's trace a single feature Task through the entire system — including a Planner question, a Developer check-fix loop, a Verification reject loop, parallel Reviewers, Human Approval, Squash Merge, and Deployment Polling.

```mermaid
sequenceDiagram
    autonumber
    actor Human as "Human Operator (Browser)"
    participant API as "Control Plane API (:3998)"
    participant DB as "PostgreSQL 16 + LISTEN/NOTIFY"
    participant Exec as "ExecutionPlane (Docker / ECS)"
    participant Worker as "Sandbox Worker (@sdlc-ai/worker-agent)"
    participant GH as "GitHub"
    participant LLM as "LLM Provider"

    Human->>API: "POST /api/tasks + POST /tasks/:id/start"
    API->>DB: "pg_advisory_xact_lock + snapshot configSnapshot + stage=PLANNING"
    API->>DB: "Insert agent_runs (PLANNER) + mint read-only Run JWT"
    API->>Exec: "launch(runSpecUrl, runToken)"
    Exec->>Worker: "Init /opt/sdlc-runtime + boot bootstrap.sh"
    Worker->>API: "GET /internal/runs/:id/spec (Bearer Run JWT)"
    Worker->>API: "POST /internal/proxy/git/... (clone defaultBranch)"
    API->>GH: "Git upload-pack (injects GITHUB_TOKEN)"
    Worker->>API: "POST /internal/proxy/llm/anthropic/... (Planner read-only)"
    API->>LLM: "Injects API key + tapLlmUsageStream()"
    Worker->>API: "POST /internal/runs/:id/complete (question: 'Use JWT or session?')"
    API->>DB: "Insert questions (PENDING) + Task status=WAITING"
    DB-->>Human: "SSE: QUESTION_CREATED"

    Human->>API: "POST /tasks/:id/questions/:qid/answer"
    API->>DB: "Update question ANSWERED + Task status=RUNNING"
    API->>Exec: "Launch new PLANNER run with Operator Clarifications"
    Worker->>API: "POST /complete (plan: '1. Edit auth.ts...')"
    API->>DB: "Save tasks.plan + transition stage=DEVELOPMENT"

    API->>Exec: "Launch DEVELOPER run (Run JWT with git:push + allowedBranch)"
    Worker->>API: "git checkout branch + OpenCodeHarness edit + component checks"
    Note over Worker: "If checks fail, loops up to maxCheckFixLoops"
    Worker->>API: "POST /internal/proxy/git/.../git-receive-pack"
    API->>API: "Verify pkt-line ref == refs/heads/<branchName> & <=32 MiB"
    API->>GH: "Push branch commit"
    Worker->>API: "POST /complete (commitSha, changedFiles)"
    API->>GH: "createOrUpdatePr() -> PR #42"
    API->>DB: "Save pullRequestNumber + transition stage=VERIFY_COMPONENT"

    API->>Exec: "Launch VERIFY run + sidecars (postgres/redis)"
    Worker->>Worker: "Start supervised processes + run Playwright (--reporter=list,json)"
    Worker->>API: "POST /internal/runs/:id/artifacts (report, screenshots, .webm video)"
    Worker->>API: "POST /complete (exitCode=1 on first fail)"
    API->>GH: "commentOnPr() with verification summary + artifact links"
    Note over API,Worker: "Reject loop (usedLoops < maxRejectLoops): jumps back to DEVELOPMENT with failure output; Developer fixes & pushes; VERIFY re-runs and passes"

    API->>DB: "Transition stage=AGENT_REVIEW"
    API->>Exec: "Launch N applicable REVIEWER sandboxes in parallel (read-only JWT)"
    Worker->>API: "POST /complete (verdict + findings[])"
    API->>DB: "evaluateAgentReviewSettlement() -> transition HUMAN_REVIEW (WAITING)"
    DB-->>Human: "SSE: APPROVAL_REQUESTED"

    Human->>API: "POST /tasks/:id/approvals/:aid/decide (APPROVED)"
    API->>GH: "Squash merge PR #42 + delete feature branch"
    API->>DB: "Save mergedCommitSha + transition stage=DEPLOY"
    loop Every 5s (pollDeployments)
        API->>GH: "Poll DeployProvider (Cloudflare / Render / GH Actions / HTTP)"
    end
    API->>DB: "All targets LIVE -> stage=DONE, status=COMPLETED"
    DB-->>Human: "SSE: TASK_STATUS_CHANGED (COMPLETED)"
```

### Key Narrative Beats
1. **Task Snapshot on Start:** At `POST /tasks/:id/start`, `WorkflowService` freezes `project.config` into `tasks.configSnapshot`. Even if someone edits the project's pipeline or components 5 minutes later, this Task finishes cleanly on the exact pipeline it started with.
2. **Question Pause & Fresh Run:** Notice that `PLANNER` does *not* keep a container idle while waiting for the human to wake up and answer a question. The `PLANNER` run completes with `{ question }`, the container is destroyed, the Task enters `WAITING`, and answering spawns a fresh `PLANNER` container with `Operator Clarifications` injected into the prompt. (By contrast, live **Pause/Steer** during `DEVELOPMENT` suspends inside the running container for up to `MAX_PAUSED_RUN_MIN = 30m`.)
3. **Verify Reject Loop:** When `VERIFY_COMPONENT` fails, `WorkflowService` posts a Markdown report + artifact links onto the GitHub PR (`renderVerificationComment()`), increments `tasks.rejectCounts[stageId]`, and — if `usedLoops < stage.maxRejectLoops` — jumps back to the preceding `DEVELOPMENT` stage with the formatted failure output in `tasks.pendingFeedback`.
4. **Atomic Parallel Reviewer Settlement:** `dispatchAgentReview()` inserts all applicable `REVIEWER` rows inside one `acquireTaskLock()` transaction so a fast-finishing reviewer can never prematurely trigger `evaluateAgentReviewSettlement()`. Only when zero `REVIEWER` runs remain active does the stage settle into `HUMAN_REVIEW`.

---

## 5. Local Development vs. AWS Production (Side-by-Side Deep Dive)

One of the cleanest engineering decisions in `sdlc-ai` is how **local Docker** and **AWS ECS Fargate** run the exact same codebase with zero branching inside `WorkflowService` or `worker-agent`.

### Layer-by-Layer Comparison

| Layer | Local Development (`./start-sdlc.sh`) | AWS Production (`./scripts/aws-deploy.sh`) |
| --- | --- | --- |
| **Web UI Serving** | `vite dev --port 3999` (`VITE_BE_ORIGIN=http://127.0.0.1:3998`) | Docker [`Dockerfile.web`](docker/Dockerfile.web) running `node server.mjs` (`:3999`) with `VITE_BE_ORIGIN=/api` |
| **API Runtime** | `pnpm --filter @sdlc-ai/api dev` (`tsx watch`) on `:3998` | Docker [`Dockerfile.api`](docker/Dockerfile.api) (`tini` + `node --import tsx src/index.ts`, 512 CPU / 1024 MiB) |
| **Worker Execution** | `LocalDockerExecutor` (`EXECUTION_PLANE=local-docker`): `docker volume create` + init `cp` + `docker run -d` | `EcsExecutor` (`EXECUTION_PLANE=ecs`): `RegisterTaskDefinition` (cached) + `RunTask` on Fargate |
| **Sidecar Networking** | `docker run --network container:<worker>` + `--add-host=<name>:127.0.0.1` | Fargate `awsvpc` task pod (all containers share loopback `127.0.0.1`) + `SDLC_SIDECAR_HOSTS` → `/etc/hosts` |
| **`/cache` Volume** | Persistent named Docker volume `sdlc-cache-<slug>:/cache` | Amazon EFS (Elastic throughput + IA after 7d) + Access Point `/projects` mounted at `/mnt/sdlc-cache`, symlinked via `SDLC_CACHE_ROOT` |
| **Artifact Storage** | `LocalFsArtifactStore` (`./artifacts` + `.meta/` + `.tmp/`) | `S3ArtifactStore` (private encrypted bucket, 30-day lifecycle expiry) |
| **PostgreSQL** | `docker-compose.yml` (`postgres:16-alpine` on `:3997`) | Private RDS PostgreSQL 16 (`db.t4g.micro`, `?sslmode=verify-full` + RDS global CA bundle baked into `Dockerfile.api`) |
| **Worker → API Callbacks** | `http://host.docker.internal:3998` (`--add-host=host.docker.internal:host-gateway`) | AWS Cloud Map private DNS `http://api.sdlc.internal:3998` (`sdlc.internal` namespace) |
| **Ingress & TLS** | Direct `http://localhost:3999` & `:3998` | Public ALB (`idle_timeout = 300s` for SSE) + optional ACM TLS + Cloudflare CNAME |
| **Host Secrets** | Local `.env` file (`SECRETS_ENCRYPTION_KEY`, fallback LLM keys) | AWS SSM Parameter Store `SecureString` injected into API task definition (`secrets[]`) |
| **Shutdown & Recovery** | `survivesApiRestart: false` (`reconcileGraceMs: 15s`); API shutdown sweeps all `sdlc.managed=true` containers; restart cancels active runs and re-dispatches stages | `survivesApiRestart: true` (`reconcileGraceMs: 45s`); single-replica recreate (`deployment_minimum_healthy_percent = 0`) leaves Fargate workers running and `adoptOrCancelRunningRuns()` re-adopts live runs on boot |

---

### AWS ECS Fargate VPC & Terraform Topology

All AWS infrastructure lives in [`infra/terraform/*.tf`](infra/terraform):

```mermaid
flowchart TB
    CF["Cloudflare DNS / Browser"] -->|"80 / 443 (TLS via ACM)"| ALB["Public ALB\n(idle_timeout=300s)\nPriority 10: /internal/* -> 403\nPriority 20: /api/* -> API TG\nDefault: /* -> Web TG"]

    subgraph VPC["AWS VPC 10.42.0.0/16 (Zero NAT Gateway)"]
        IGW["Internet Gateway"]

        subgraph PublicSubnets["2 Public Subnets (10.42.1.0/24, 10.42.2.0/24)"]
            WebSvc["ECS Service: web (1 replica, 256/512)\n:3999 server.mjs"]
            ApiSvc["ECS Service: api (1 replica, 512/1024)\n:3998 Hono + Cloud Map api.sdlc.internal"]
            Workers["Ephemeral Fargate Workers (assign_public_ip=true)\nsdlc-runtime-init -> worker + sc-* sidecars"]
        end

        subgraph PrivateSubnets["2 Private Subnets (10.42.11.0/24, 10.42.12.0/24)"]
            RDS["RDS PostgreSQL 16\n(db.t4g.micro, SG: API :5432 only)"]
            EFS["Amazon EFS + Access Point /projects\n(SG: Workers NFS :2049 only)"]
        end
    end

    subgraph AccountServices["AWS Managed Services"]
        ECR["ECR Repositories (keep last 5)\napi, web, runtime"]
        S3["Private S3 Bucket\nArtifacts (30-day expiry)"]
        SSM["SSM Parameter Store (SecureString)\nDATABASE_URL, SECRETS_ENCRYPTION_KEY, LLM keys"]
        CW["CloudWatch Logs (7-day retention)\n/ecs/.../api, /web, /workers"]
    end

    ALB --> WebSvc
    ALB --> ApiSvc
    ApiSvc -->|":5432 verify-full"| RDS
    ApiSvc -->|"Put/Get/DeleteObject"| S3
    ApiSvc -->|"RunTask / StopTask / DescribeTasks"| Workers
    ApiSvc -.->|"Boot secrets"| SSM
    Workers -->|"http://api.sdlc.internal:3998"| ApiSvc
    Workers -->|":2049 NFS"| EFS
    Workers -->|"Direct IGW egress (ECR, npm, PyPI, mise)"| IGW
    Workers -.->|"init/worker/sc-* logs"| CW
    ApiSvc -.->|"Pull images"| ECR
```

---

### The 5 Design Patterns That Prevent Local-vs-Prod Drift

1. **Deepened `ExecutionPlane` Strategy + Capabilities ([`apps/api/src/ports.ts`](apps/api/src/ports.ts#L49-L65)):**
   `ExecutionPlane` exposes `launch()`, `stop()`, `inspect()`, `sweepOrphans()`, `checkRuntimeHealth()`, `onControlPlaneShutdown()`, **plus** a declarative `capabilities` object (`{ survivesApiRestart: boolean, reconcileGraceMs: number }`). `WorkflowService` never checks `if (env.EXECUTION_PLANE === "ecs")` — it simply queries `capabilities.survivesApiRestart` to decide whether to cancel or re-adopt live runs on boot, and `capabilities.reconcileGraceMs` (`15s` for Docker vs `45s` for Fargate image pulls) before declaring a stalled container dead.
2. **Single Composition Root ([`apps/api/src/execution/factory.ts`](apps/api/src/execution/factory.ts)):**
   `createExecutionContext()` is the *only* place that inspects `EXECUTION_PLANE`, validates `EcsExecutionConfigSchema`, selects `LocalFsArtifactStore` vs `S3ArtifactStore`, and computes `workerControlPlaneUrl` (`host.docker.internal:3998` vs `http://api.sdlc.internal:3998`). Adding Kubernetes or Fly Machines touches only this file + one adapter.
3. **Shared `prepareLaunchSpec()` ([`apps/api/src/execution/launch-spec.ts`](apps/api/src/execution/launch-spec.ts)):**
   Both `LocalDockerExecutor` and `EcsExecutor` pass `LaunchRunRequest` through `prepareLaunchSpec()`, guaranteeing identical identifier sanitization, duplicate sidecar rejection, sidecar `${{ secrets.* }}` resolution, and minimal worker env (`SDLC_RUN_SPEC_URL` + `SDLC_RUN_TOKEN` only — never leaking raw `req.env` templates).
4. **Cache-Aside `ecs_task_definitions` + Pure Fargate Sizing ([`ecs-task-def-store.ts`](apps/api/src/execution/ecs-task-def-store.ts), [`fargate-sizing.ts`](apps/api/src/execution/fargate-sizing.ts)):**
   Registering an ECS Task Definition on every run is slow and hits AWS rate limits. `computeTaskDefShapeHash()` hashes only immutable structural fields (images, snapped CPU/memory via `snapToFargateSizing()`'s exact `FARGATE_MATRIX`, ephemeral storage, sidecar definitions, EFS IDs, IAM roles — never secrets or tokens), looks up `ecs_task_definitions` in Postgres, registers only on a miss, and auto-evicts/re-registers if `RunTask` encounters an inactive task definition.
5. **Local Fargate Parity Harness ([`sandbox/smoke.sh`](sandbox/smoke.sh#L113-L135)):**
   Test `4/4` in `sandbox/smoke.sh` runs `mcr.microsoft.com/playwright:v1.62.1-noble` locally with `--shm-size=64m`, `-e SDLC_CACHE_ROOT=/mnt/sdlc-cache/smoke`, and `-e SDLC_SIDECAR_HOSTS=postgres,redis` — exercising the exact Fargate `/dev/shm`, EFS symlink, `/tmp/sdlc-chrome --disable-dev-shm-usage`, and `/etc/hosts` code paths on a developer laptop before any AWS deploy.

---

### Cost & AWS Free Plan Trade-Offs

The Terraform stack in [`infra/terraform/`](infra/terraform) is intentionally engineered to run on minimal monthly spend / AWS Free Plan limits:
- **Zero NAT Gateway (~$35–$45/mo saved):** Instead of placing Fargate workers in private subnets behind a NAT Gateway (plus $0.045/GB data processing for large Docker image pulls and package installs), API, Web, and Workers run in **public subnets** with `assign_public_ip = true` and strict **Security Group isolation** (workers have *zero* ingress rules; API only allows ALB + worker SG on `:3998`; RDS only allows API SG on `:5432`; EFS only allows worker SG on `:2049`).
- **Single-Replica Recreate API (`desired_count = 1`, `deployment_minimum_healthy_percent = 0`):** Zero double-capacity cost during deploys; workers keep running on Fargate (`survivesApiRestart = true`) and are re-adopted when the new API container passes health checks.
- **RDS Free-Plan Settings:** `db_instance_class = "db.t4g.micro"`, `db_backup_retention_period = 0` (disables automated backups, required on AWS Free Plan), `db_skip_final_snapshot = true`, `deletion_protection = false`.
- **ECR & S3 & CloudWatch Caps:** ECR lifecycle policies retain only the **5 most recent images** per repo (`ecr.tf`), S3 artifacts expire after **30 days** (`s3.tf`), CloudWatch logs expire after **7 days**, and `containerInsights` is `"disabled"` (`ecs.tf`).
- **Clean Teardown:** [`scripts/aws-destroy.sh`](scripts/aws-destroy.sh) scales `api`/`web` to `0`, stops all running Fargate worker tasks, waits for the cluster to drain, deregisters all `sdlc-worker-*` task definitions, and runs `terraform destroy`.

---

## 6. Failure Modes, Edge Cases & Scaling to 10x

Every clean v1 architecture makes deliberate single-node or cost-saving assumptions. Here is what breaks first as you scale `sdlc-ai` 10x, and the exact upgrade path:

| Area | Current Design & Failure Mode | 10x Production Evolution |
| --- | --- | --- |
| **User Authentication** | Control Plane routes (`/api/tasks`, `/api/projects`, Web UI) rely on network boundary (`allowed_ingress_cidrs`) + CORS (`CONTROL_PLANE_URL`). No user login/RBAC is built into Hono. | Put **Cloudflare Access** or **AWS ALB OIDC** in front of the ALB, or add JWT/session middleware in `apps/api/src/routes/app.ts` + per-project RBAC tables. |
| **Multi-Replica API State** | `EventBus` already uses PG `LISTEN/NOTIFY` across replicas, **but** `WorkflowService` keeps `logBuffers` (for `run.log` artifact flushing), `activeRunSpecs`, `chains`, and `missingOrExitedSince` **in process memory**, and runs `deployTicker`/`reconcileTicker` on every replica. | Externalize `logBuffers` + `activeRunSpecs` to **Redis** (or stream logs straight to S3/DB chunks), guard `pollDeployments`/`reconcileActiveRuns` with PostgreSQL advisory leader locks, and disable `LocalDockerExecutor` (ECS/K8s only). |
| **Docker Hub Pull Rate Limits** | Fargate workers pull stock images (like `mcr.microsoft.com/playwright` or `postgres` sidecars) directly over the IGW, which can hit Docker Hub unauthenticated pull limits under parallel bursts. | Enable **Amazon ECR Pull-Through Cache** rules for Docker Hub / `ghcr.io` / `mcr.microsoft.com` and rewrite image prefixes in `EcsExecutor`. |
| **Compute Cost at High Volume** | All Fargate workers launch on standard On-Demand `FARGATE`. | Use **`FARGATE_SPOT`** capacity providers in `EcsExecutor` for retryable stages (`PLANNING`, `VERIFY_COMPONENT`, `AGENT_REVIEW`) with On-Demand fallback. |
| **Terraform State Safety** | `infra/terraform/terraform.tfstate` is **local only** (gitignored); losing a laptop loses Terraform's view of the stack ([`docs/AWS_DEPLOY.md`](docs/AWS_DEPLOY.md#L8-L9)). | Configure a remote **S3 backend with native S3 lockfile** (`use_lockfile = true`) or DynamoDB locking so CI/CD and teammates share state safely. |
| **Database Durability & Backups** | `db_backup_retention_period = 0` and `db_skip_final_snapshot = true` allow zero-cost AWS Free Plan deploys, meaning an RDS failure or accidental destroy loses all Projects, encrypted secrets, and Task history. | On a paid AWS plan, set `db_backup_retention_period >= 7`, `deletion_protection = true`, `db_skip_final_snapshot = false`, and enable Multi-AZ RDS. |
| **EFS Cache Contention & Size** | All workers for a project share `/mnt/sdlc-cache/<projectSlug>`. `mise` is safely locked with `flock /cache/.mise.lock`, but concurrent `pnpm`/`cargo` writes or unbounded growth can eventually contend or bloat EFS storage. | Add periodic cache-pruning worker jobs or per-toolchain versioned cache directories with EFS lifecycle policies. |

---

*Generated directly from the `sdlc-ai` codebase (`apps/web`, `apps/api`, `packages/shared`, `packages/worker-agent`, `sandbox/`, `docker/`, `infra/terraform/`, `scripts/`).*

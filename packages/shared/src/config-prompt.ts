import { DEFAULT_RUNTIME_IMAGE, ProjectConfigV3Schema, type ProjectConfigV3 } from "./config";
import { LOCAL_DEPENDENCY_AUDIT_RULES } from "./mcp-prompt";

/**
 * Generic, schema-validated `ProjectConfigV3` example embedded in the copyable
 * coding-agent prompt so an external coding agent can inspect any repository and
 * output a valid config JSON for manual paste in `/projects/new`.
 */
export const CONFIG_REFERENCE_EXAMPLE: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  vcs: {
    provider: "github",
    createIssueOnTask: false,
    branchTemplate: "task/{{id}}-{{slug}}",
  },
  runtime: {
    image: DEFAULT_RUNTIME_IMAGE,
    toolchains: {
      pnpm: "9",
    },
    requireBins: [],
    resources: {
      cpu: 2,
      memoryMb: 4096,
    },
    env: {
      DATABASE_URL: "postgres://postgres:${{ secrets.DB_PASSWORD }}@postgres:5432/app",
    },
    globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
    sidecars: [
      {
        name: "postgres",
        image: "postgres:16-alpine",
        ports: [5432],
        env: {
          POSTGRES_USER: "postgres",
          POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}",
          POSTGRES_DB: "app",
        },
        readyTimeoutSec: 60,
      },
    ],
  },
  agent: {
    harness: "opencode",
    models: {
      developer: "opencode/deepseek-v4.1-flash-free",
      fast: "opencode/deepseek-v4.1-flash-free",
    },
    timeoutMin: {
      planning: 15,
      development: 45,
      review: 15,
      testWriter: 20,
    },
  },
  components: [
    {
      id: "api",
      name: "Backend API",
      dir: "apps/api",
      paths: ["apps/api/**"],
      testPaths: ["apps/api/**/*.test.*"],
      checks: [{ name: "typecheck", command: "pnpm --filter api typecheck" }],
      unitTests: [{ name: "unit", command: "pnpm --filter api test" }],
    },
    {
      id: "web",
      name: "Web App",
      dir: "apps/web",
      paths: ["apps/web/**"],
      testPaths: ["apps/web/**/*.test.*", "apps/web/e2e/**"],
      dependsOn: ["api"],
      checks: [
        { name: "typecheck", command: "pnpm --filter web typecheck" },
        { name: "build", command: "pnpm --filter web build" },
      ],
      verify: {
        runner: "playwright",
        prepare: [{ name: "migrate", command: "pnpm --filter api db:migrate" }],
        processes: [
          {
            name: "api",
            command: "pnpm --filter api start",
            readyUrl: "http://127.0.0.1:4000/health",
            readyTimeoutSec: 60,
          },
          {
            name: "web",
            command: "pnpm --filter web preview --port 4173",
            readyUrl: "http://127.0.0.1:4173",
            readyTimeoutSec: 60,
          },
        ],
        tests: [{ name: "e2e", command: "pnpm --filter web test:e2e" }],
        artifactsDir: "apps/web/test-results",
        includeDependencySetup: true,
      },
    },
  ],
  scope: {
    globalPaths: ["package.json", "pnpm-lock.yaml"],
    ignorePaths: ["**/*.md", "docs/**"],
  },
  reviewers: [
    {
      id: "backend",
      name: "Backend Reviewer",
      preset: "backend",
      checklist: [
        "Verify validation, error handling, and database/transaction safety",
        "Check API backwards-compatibility and auth enforcement",
      ],
      appliesTo: ["api"],
    },
    {
      id: "frontend",
      name: "Frontend Reviewer",
      preset: "frontend",
      checklist: [
        "Verify UI state management, error states, and accessibility",
        "Check API client usage and responsiveness",
      ],
      appliesTo: ["web"],
    },
    {
      id: "security",
      name: "Security Reviewer",
      preset: "security",
      checklist: [
        "Check for hardcoded secrets, injection risks, and missing auth checks",
      ],
      appliesTo: "all",
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    {
      id: "verify-web",
      name: "E2E Verification",
      kind: "VERIFY_COMPONENT",
      componentId: "web",
      onFailure: "reject_to_dev",
      maxRejectLoops: 1,
    },
    {
      id: "agent-review",
      name: "Agent Review",
      kind: "AGENT_REVIEW",
      reviewerIds: ["backend", "frontend", "security"],
      onReject: "human_review",
    },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
  contextFiles: ["AGENTS.md", "CLAUDE.md", "README.md"],
});

export interface ConfigPromptRepoContext {
  owner?: string;
  repo?: string;
  defaultBranch?: string;
}

export function buildConfigGeneratorPrompt(repo?: ConfigPromptRepoContext): string {
  const owner = repo?.owner?.trim();
  const repoName = repo?.repo?.trim();
  const defaultBranch = repo?.defaultBranch?.trim() || "main";
  const repoLine =
    owner && repoName
      ? `Target repository: \`${owner}/${repoName}\` (default branch: \`${defaultBranch}\`)`
      : `Target repository: the current working directory (default branch: \`${defaultBranch}\`)`;

  return [
    "Inspect this repository thoroughly and generate a valid SDLC-AI `ProjectConfigV3` JSON object that I can paste into the New Project form.",
    "",
    repoLine,
    "",
    "## What to inspect in the repository (Do NOT omit databases or local services)",
    "1. Directory structure, monorepo/workspace setup, and package manifests (`package.json`, `*.csproj`, `pyproject.toml`, `go.mod`, `Cargo.toml`, etc.) and lockfiles (`pnpm-lock.yaml`, `package-lock.json`, etc.).",
    "2. Required language runtimes/toolchains (Node, pnpm, .NET SDK, Python/uv, Rust, Go) and version files (`.nvmrc`, `.node-version`, `.tool-versions`, `.mise.toml`, `global.json`, `packageManager`, `rust-toolchain.toml`).",
    "3. Build, lint, typecheck, unit test, and E2E/Playwright commands, dev/preview servers, ports, health endpoints, and test artifact directories (`test-results`, `playwright-report`).",
    "4. ALL local backing services, databases, and environment requirements: inspect `docker-compose*`, `compose.*`, `Dockerfile*`, `.devcontainer/`, `Procfile`, `Makefile`, `Justfile`, startup scripts, `package.json` scripts (`db:up`, `dev:local`), `.env.example`/`.env*`, and ORM/migration files (`prisma/`, `drizzle.config.*`, `alembic/`, TypeORM, Mongoose, EF Core, Rails `database.yml`). Identify every database (PostgreSQL + version/extensions, MySQL, MongoDB, SQLite), cache/broker (Redis, Valkey, RabbitMQ, Kafka), and emulator/storage (MinIO, LocalStack, Mailpit) needed to run or test locally.",
    "5. Repo instructions/context files (`AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`, `README.md`).",
    "",
    "## Local Dependency & Backing-Service Checklist",
    ...LOCAL_DEPENDENCY_AUDIT_RULES.map((rule, idx) => `${idx + 1}. ${rule}`),
    "",
    "## Strict `ProjectConfigV3` rules & sandbox constraints",
    `- Worker sandbox image defaults to \`${DEFAULT_RUNTIME_IMAGE}\` (Linux x86_64/arm64 with Node & Chromium). Request extra runtimes/package managers via \`runtime.toolchains\` (installed with \`mise\`, e.g. \`{ "pnpm": "9.15.0" }\` or \`{ "dotnet": "8" }\`).`,
    "- Sidecar containers share `127.0.0.1` loopback with the worker and host-resolve by sidecar `name` (e.g., `postgres`). Do **NOT** put `pg_isready` in `sidecars[].readyCmd` because `pg_isready` is not installed in the Playwright worker image — TCP port readiness is probed automatically.",
    "- Every check, unit test, and verify command MUST exit after completion (never use watch mode: use `vitest run` or `npm test -- --run`, `jest --ci`, `ng test --watch=false`, etc.).",
    "- `components[]` are topologically sorted via `dependsOn`. Each component's `setup`, `checks`, and `unitTests` only affect components whose `paths` changed (plus reverse dependents for non-test edits). Optionally specify `testPaths` so test-only edits stay leaf-only.",
    "- If a `VERIFY_COMPONENT` stage runs with mocked backends (so it does not need `dependsOn` component setup commands), set `verify.includeDependencySetup: false` or specify explicit `verify.setupComponents`.",
    "- `verify.processes[]` require either an `http`/`https` `readyUrl` or a non-blank `readyCmd`. Prefer `127.0.0.1` URLs.",
    "- Optionally configure top-level `preview` (`{ processes, expose: { port, path?, rewriteHost? }, prepare?, componentId?, setupComponents?, ttlMinutes?, autoStartOnHumanReview? }`) when the repo can boot an interactive dev/preview server on `127.0.0.1:<port>` for ephemeral feature previews during `HUMAN_REVIEW`.",
    "- Never hardcode real credentials or tokens. Reference secrets as `${{ secrets.SECRET_NAME }}` inside `runtime.env`, `envFiles`, `sidecars[].env`, or commands, and list every required runtime/LLM secret name separately after the JSON (GitHub repository access is handled automatically via the GitHub App installation, so do not ask for `GITHUB_TOKEN`).",
    "- Allowed `pipeline[].kind` values (in execution order): `PLANNING`, `DEVELOPMENT`, `VERIFY_COMPONENT`, `COMMAND_GATE`, `GITHUB_CHECKS`, `AGENT_REVIEW`, `HUMAN_REVIEW`, `DEPLOY`. Keep `PLANNING` -> `DEVELOPMENT` -> optional `VERIFY_COMPONENT`/`COMMAND_GATE`/`AGENT_REVIEW` -> `HUMAN_REVIEW` (omit `DEPLOY` unless a deploy target is configured).",
    "- Return ONLY one valid JSON code block matching the schema (no comments inside the JSON), followed by a brief list of secrets to configure in SDLC-AI.",
    "",
    "## `ProjectConfigV3` Reference Example",
    "```json",
    JSON.stringify(CONFIG_REFERENCE_EXAMPLE, null, 2),
    "```",
  ].join("\n");
}

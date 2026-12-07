export interface McpSetupPromptOptions {
  mcpUrl: string;
  authMode?: "oauth" | "bearer";
  bearerToken?: string | null;
  org?: { name: string; slug: string } | null;
}

export interface McpOnboardingRepoContext {
  owner?: string;
  repo?: string;
  defaultBranch?: string;
}

/**
 * Shared local-dependency audit checklist used across agent setup prompts,
 * standalone config-generation prompts, and the inbound MCP server itself so
 * agents never register only frontend/backend while omitting databases, caches,
 * queues, emulators, or DB migrations.
 */
export const LOCAL_DEPENDENCY_AUDIT_RULES: readonly string[] = [
  "Inspect ALL files that reveal local runtime and backing-service dependencies BEFORE authoring `ProjectConfigV3`:\n" +
    "  - Container & local orchestration: `docker-compose.yml`, `docker-compose.*.yml`, `compose.yml`, `compose.yaml`, `Dockerfile*`, `.devcontainer/`, `Procfile`, `Makefile`, `Justfile`, `Tiltfile`, startup scripts (`start*.sh`, `scripts/dev*`), and `package.json` scripts (`db:up`, `dev:local`, `services:up`, etc.).\n" +
    "  - Environment & app config: `.env.example`, `.env.sample`, `.env.local.example`, `.env.test`, `config/`, `appsettings*.json`, `application*.yml`, `wrangler.*`.\n" +
    "  - Databases, ORMs & migrations: Prisma (`prisma/schema.prisma`), Drizzle (`drizzle.config.*`), TypeORM, Sequelize, Knex, Mongoose, SQLAlchemy, Alembic, Django `DATABASES`, Rails `config/database.yml`, EF Core, Flyway, Liquibase, Go `sqlc`/goose/golang-migrate.",
  "Do NOT register only frontend and backend components and omit required backing services. Identify EVERY local service required to boot, test, migrate, or preview the application:\n" +
    "  - Databases: PostgreSQL (check exact major version & extensions such as `pgvector/pgvector:pg16` or `postgis/postgis`), MySQL / MariaDB, MongoDB, ClickHouse, CockroachDB, DynamoDB Local, or SQLite file paths.\n" +
    "  - Caches, queues & message brokers: Redis / Valkey, Memcached, RabbitMQ, Kafka / Redpanda, NATS.\n" +
    "  - Storage, search, email & cloud emulators: MinIO / LocalStack / Azurite, Elasticsearch / OpenSearch / Meilisearch / Typesense, Mailpit / Mailhog, Firebase Emulators, Keycloak.",
  "Declare EVERY required local service in `runtime.sidecars[]` (`{ name, image, ports, env, command?, readyTimeoutSec }`) and wire its matching connection strings, hosts, ports, and credentials into `runtime.env` and/or `components[].envFiles`.",
  "Sidecar networking constraint: sidecars share `127.0.0.1` loopback with the worker container and resolve by sidecar `name` (e.g., `postgres:5432` or `127.0.0.1:5432`). Do NOT put `pg_isready` (or database CLIs absent from the Playwright worker image) in `sidecars[].readyCmd` — TCP port readiness is probed automatically.",
  "Database initialization & migrations: add schema push, migration, and seed commands (e.g., `prisma migrate deploy`, `drizzle-kit migrate`, `alembic upgrade head`, `db:migrate`, `db:seed`) to `verify.prepare` and `preview.prepare` (and to component `setup` if unit tests require a live database).",
  "Runtimes & binaries: check `.nvmrc`, `.node-version`, `.tool-versions`, `.mise.toml`, `packageManager`, `global.json`, `pyproject.toml`, `go.mod`, and `rust-toolchain.toml`, and declare any non-default runtimes in `runtime.toolchains` (installed via `mise`) and `runtime.requireBins`.",
  "Non-watch commands only: every `setup`, `checks`, `unitTests`, `prepare`, and `verify.tests` command MUST exit on completion (e.g., `vitest run`, `jest --ci`, `ng test --watch=false`, `pytest`). `verify.processes[]` and `preview.processes[]` require an `http`/`https` `readyUrl` or non-blank `readyCmd` (prefer `127.0.0.1`).",
  "Secrets & credentials: NEVER hardcode real external API keys or pass secrets over MCP. Reference real external secrets as `${{ secrets.SECRET_NAME }}` inside `runtime.env`, `envFiles`, `sidecars[].env`, or commands. For ephemeral sandbox-only sidecars (e.g., local Postgres), either use matching local test credentials in both `sidecars[].env` and `runtime.env` or reference `${{ secrets.DB_PASSWORD }}` consistently and ask the user to add it in Project Settings (never ask for `GITHUB_TOKEN`; GitHub App installation handles git access).",
];

function buildConnectionBlock(options: McpSetupPromptOptions): string {
  const mcpUrl = options.mcpUrl.trim();
  const authMode = options.authMode ?? "oauth";
  const orgLine = options.org
    ? `- **Active Organization**: \`${options.org.name}\` (\`${options.org.slug}\`)`
    : null;

  if (authMode === "bearer") {
    const tokenValue = options.bearerToken?.trim() || "<YOUR_MCP_TOKEN>";
    const claudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}" --header "Authorization: Bearer ${tokenValue}"`;
    const mcpJson = JSON.stringify(
      {
        mcpServers: {
          "sdlc-ai": {
            type: "http",
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${tokenValue}`,
            },
          },
        },
      },
      null,
      2,
    );
    const cursorJson = JSON.stringify(
      {
        mcpServers: {
          "sdlc-ai": {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${tokenValue}`,
            },
          },
        },
      },
      null,
      2,
    );
    const opencodeJson = JSON.stringify(
      {
        mcp: {
          "sdlc-ai": {
            type: "remote",
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${tokenValue}`,
            },
          },
        },
      },
      null,
      2,
    );

    return [
      "## 1. Connect the SDLC-AI MCP Server (Static Bearer Token)",
      `- **Server Name**: \`sdlc-ai\``,
      `- **MCP Endpoint URL**: \`${mcpUrl}\``,
      `- **Transport**: Streamable HTTP`,
      `- **Auth**: Static Bearer token (\`Authorization: Bearer ${tokenValue}\`)`,
      ...(orgLine ? [orgLine] : []),
      "",
      "Configure this MCP server in your current agent/client if it is not already connected:",
      `- **Claude Code CLI**: \`${claudeCli}\``,
      "- **`.mcp.json` (Claude Code)**:",
      "```json",
      mcpJson,
      "```",
      "- **`.cursor/mcp.json` or `~/.cursor/mcp.json` (Cursor)**:",
      "```json",
      cursorJson,
      "```",
      "- **`opencode.json` (OpenCode)**:",
      "```json",
      opencodeJson,
      "```",
      "",
      "After adding the server, verify connectivity by calling `list_projects` and `get_project_config_schema`.",
    ].join("\n");
  }

  const claudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}"`;
  const codexCli = `codex mcp add sdlc-ai --url "${mcpUrl}"`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const opencodeJson = JSON.stringify(
    {
      mcp: {
        "sdlc-ai": {
          type: "remote",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  return [
    "## 1. Connect the SDLC-AI MCP Server (OAuth 2.1 + PKCE)",
    `- **Server Name**: \`sdlc-ai\``,
    `- **MCP Endpoint URL**: \`${mcpUrl}\``,
    `- **Transport**: Streamable HTTP`,
    `- **Auth**: OAuth 2.1 + PKCE (auto-discovered via \`/.well-known/oauth-protected-resource\`; opens browser on connect)`,
    ...(orgLine ? [orgLine] : []),
    "",
    "Configure this MCP server in your current agent/client if it is not already connected:",
    `- **Claude Code CLI**: \`${claudeCli}\``,
    `- **Codex CLI**: \`${codexCli}\``,
    "- **`.mcp.json` (Claude Code / Grok Build / generic `mcpServers`)**:",
    "```json",
    mcpJson,
    "```",
    "- **`.cursor/mcp.json` or `~/.cursor/mcp.json` (Cursor)**:",
    "```json",
    cursorJson,
    "```",
    "- **`opencode.json` (OpenCode, then run `opencode mcp auth sdlc-ai`)**:",
    "```json",
    opencodeJson,
    "```",
    "",
    "After adding the server and completing OAuth sign-in, verify connectivity by calling `list_projects` and `get_project_config_schema`.",
  ].join("\n");
}

function formatAuditRules(startAt = 1): string {
  return LOCAL_DEPENDENCY_AUDIT_RULES.map((rule, idx) => `${idx + startAt}. ${rule}`).join("\n");
}

export function buildMcpProjectOnboardingPrompt(repo?: McpOnboardingRepoContext): string {
  const owner = repo?.owner?.trim();
  const repoName = repo?.repo?.trim();
  const defaultBranch = repo?.defaultBranch?.trim() || "main";
  const targetLine =
    owner && repoName
      ? `Target repository: \`${owner}/${repoName}\` (default branch: \`${defaultBranch}\`)`
      : `Target repository: inspect the current repository (GitHub owner, repo name, and default branch \`${defaultBranch}\`).`;

  return [
    "Onboard this repository to SDLC-AI using the connected `sdlc-ai` MCP server.",
    "",
    targetLine,
    "",
    "## Mandatory Onboarding Workflow",
    "1. Call `get_project_config_schema` (or read `sdlc://schemas/project-config-v3`) first so you have the exact `ProjectConfigV3` schema, field names, and full-stack sidecar reference example. Never guess fields or register a bare starter config.",
    "2. Perform a complete repository & local-dependency audit before writing `ProjectConfigV3`:",
    formatAuditRules(),
    "3. Pre-registration completeness check — confirm ALL of the following before calling `register_project` (or `update_project` if the project is already registered):",
    "   - Every database, cache, queue, search engine, or emulator in `docker-compose*`, `.env*`, ORM configs, or startup scripts is declared in `runtime.sidecars[]`.",
    "   - Every connection string and environment variable (`DATABASE_URL`, `REDIS_URL`, etc.) is wired into `runtime.env` or `components[].envFiles` with matching sidecar hostnames/ports/credentials.",
    "   - Database migration/push/seed commands are present in `verify.prepare` and `preview.prepare` (and component `setup` if unit tests need a live DB).",
    "   - Every application service (frontend, backend, workers, shared packages) is represented in `components[]` with accurate `dir`, `paths`, `dependsOn`, non-watch `checks`, and `unitTests`.",
    "   - All non-default runtimes (`pnpm`, `python`, `uv`, `go`, `dotnet`, `rust`, etc.) are declared in `runtime.toolchains` / `runtime.requireBins`.",
    "   - End-to-end verification (`verify`) and live feature `preview` are configured when the repo has an E2E suite or runnable dev/preview servers.",
    "   - External API keys/secrets use `${{ secrets.SECRET_NAME }}` and are NEVER passed in tool parameters.",
    "4. Call `register_project` (or `update_project`), then inspect `missingSecrets` and `links` in the response. Share `links.githubAppUrl`, `links.secretsUrl`, and the exact secret names the user needs to enter in the browser. Once the GitHub App and secrets are configured, you can immediately verify the setup with `start_preview({ projectId })` without creating a task.",
  ].join("\n");
}

export function buildMcpSetupPrompt(options: McpSetupPromptOptions): string {
  return [
    "Set up and configure the **SDLC-AI** hosted MCP server in my coding agent/environment, learn everything SDLC-AI does, and confirm once it is ready to onboard repositories and run autonomous software delivery tasks.",
    "",
    buildConnectionBlock(options),
    "",
    "## 2. What SDLC-AI Is & Everything It Does",
    "SDLC-AI is a multi-tenant autonomous software delivery control plane. Given a registered GitHub repository (`Project`) and a `ProjectConfigV3` manifest, it runs tasks inside isolated container sandboxes with full-stack sidecar containers (Postgres, Redis, etc.) through a gated pipeline:",
    "- **PLANNING**: Inspects the repo in an isolated sandbox, writes a concrete implementation `Plan`, and can ask at most one clarifying `Question` (paused in `WAITING` until answered via `steer_task` / `answer_task_question`).",
    "- **DEVELOPMENT**: Implements the plan inside the sandbox, runs each affected component's `setup`, `checks`, and `unitTests` (with automatic fix loops), and pushes commits + opens a GitHub PR via a branch-locked Git proxy.",
    "- **VERIFY_COMPONENT / COMMAND_GATE / GITHUB_CHECKS**: Boots the project's full-stack runtime (app processes + `runtime.sidecars[]` + DB migrations), runs deterministic Playwright/E2E suites or command gates, and archives HTML reports, traces, and videos.",
    "- **AGENT_REVIEW**: Runs configured specialist reviewers (`backend`, `frontend`, `security`, `general`) in parallel against the PR diff and produces structured findings + verdicts.",
    "- **HUMAN_REVIEW & Live Feature Previews**: Humans inspect the plan, PR diff, E2E artifacts, reviewer findings, and an optional live ephemeral full-stack preview (`start_preview`, `promote_preview`, `tail_preview_logs`), then approve/merge or reject back to development. You can also call `start_preview({ projectId })` directly without a task (e.g. to verify GitHub App, secrets, sidecars, and preview configuration on the default branch or any branch).",
    "- **Standalone Ephemeral E2E (`run_ephemeral_e2e`)**: Spin up the full stack + sidecars on demand for any branch, commit, or PR without creating a coding task.",
    "- **Browser-Only Governance Boundaries**: Secrets (`links.secretsUrl`), GitHub App installation (`links.githubAppUrl`), and `HUMAN_REVIEW` approvals / PR merges (`links.decisionUrl`) are strictly browser-only. Never ask the user to paste secrets into chat or pass `secrets` over MCP — always share the clickable browser links returned by `register_project`, `update_project`, `get_project`, `get_task_status`, or `get_action_links`.",
    "",
    "## 3. SDLC-AI MCP Tool Surface",
    "- **Projects & Config**: `get_project_config_schema`, `register_project`, `update_project`, `update_project_settings`, `list_projects`, `get_project`, `list_models`, `archive_project`, `restore_project`, `delete_project`",
    "- **Tasks & Steering**: `create_task`, `start_task`, `list_tasks`, `get_task_status`, `steer_task`, `answer_task_question`, `pause_task`, `resume_task`, `retry_task`, `retry_task_new_branch`, `stop_task`, `send_back_task`, `list_task_artifacts`, `delete_task`",
    "- **Reviews**: `decide_review`, `update_review`, `send_review_back`",
    "- **Standalone Ephemeral E2E**: `run_ephemeral_e2e`, `get_ephemeral_e2e_status`, `tail_ephemeral_e2e_logs`, `cancel_ephemeral_e2e`",
    "- **Live Previews & Links**: `start_preview`, `get_preview`, `extend_preview`, `promote_preview`, `demote_preview`, `stop_preview`, `tail_preview_logs`, `get_action_links`",
    "",
    "## 4. MANDATORY Rule When Onboarding Any Project to SDLC-AI",
    "Whenever I ask you to onboard or update a repository in SDLC-AI (now or in future turns), you MUST perform a **full local-dependency and infrastructure audit** — NEVER register only frontend and backend components while forgetting databases, caches, queues, migrations, or local services:",
    "",
    "1. Call `get_project_config_schema` (or read `sdlc://schemas/project-config-v3`) first to inspect the exact `ProjectConfigV3` schema and `fullStackExample`.",
    formatAuditRules(2),
    "",
    "### Pre-Registration Self-Check (Required Before Calling `register_project` or `update_project`)",
    "- Did I check `docker-compose*`, `.env*`, ORM/migration configs, and `package.json`/startup scripts for **every** database, cache, queue, search engine, or emulator needed to run locally?",
    "- Is every required local backing service declared in `runtime.sidecars[]` with matching ports, image version, and environment variables?",
    "- Are database connection strings (`DATABASE_URL`, `REDIS_URL`, etc.) wired into `runtime.env` / `components[].envFiles` using the sidecar name or `127.0.0.1`?",
    "- Are DB migrations/pushes/seeds included in `verify.prepare` and `preview.prepare`?",
    "- Did I avoid putting `pg_isready` (or missing DB CLIs) in `sidecars[].readyCmd`?",
    "- Are all app components, `dependsOn`, non-watch `checks`, `unitTests`, `verify`, `preview`, and `runtime.toolchains` accurately configured?",
    "- After calling `register_project`, did I give the user `links.githubAppUrl`, `links.secretsUrl`, and every secret name listed in `missingSecrets`?",
    "",
    "Please set up the `sdlc-ai` MCP connection now, verify it works, and let me know once you are ready (or ask which repository I want to onboard).",
  ].join("\n");
}

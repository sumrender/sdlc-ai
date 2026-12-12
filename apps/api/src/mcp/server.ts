import { and, asc, eq } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { ZodError, z } from "zod";
import {
  AnswerQuestionSchema,
  CONFIG_REFERENCE_EXAMPLE,
  CreateTaskSchema,
  DecideReviewSchema,
  DeleteTaskSchema,
  ExtendPreviewSchema,
  FindingSchema,
  HumanReviewDecisionSchema,
  LOCAL_DEPENDENCY_AUDIT_RULES,
  MAX_PREVIEW_TTL_MINUTES,
  MIN_PREVIEW_TTL_MINUTES,
  MaxConcurrentTasksSchema,
  PauseTaskSchema,
  ProjectConfigV3Schema,
  ProjectModelsUpdateSchema,
  ProjectSlugSchema,
  RepositorySchema,
  ResumeTaskSchema,
  SendReviewBackSchema,
  SlugSchema,
  StartE2eRunSchema,
  StartProjectPreviewSchema,
  TaskStageKindSchema,
  UpdateProjectSettingsSchema,
  VerdictSchema,
  VerifyCaptureModeSchema,
  buildMcpProjectOnboardingPrompt,
  extractSecretRefs,
  redactSecrets,
  type E2eRunDetailDto,
  type ProjectConfigV3,
  type ProjectConfigV3Input,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { artifacts, organizations } from "../db/schema.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { resolveAvailableModelsForOrg } from "../integrations/models-resolver.js";
import type { Deps } from "../pipeline/deps.js";
import {
  archiveProjectRecord,
  createProjectRecord,
  deleteProjectRecord,
  restoreProjectRecord,
  updateProjectRecord,
  updateProjectSettingsRecord,
} from "../pipeline/projects-service.js";
import {
  listOrgSecretsMeta,
  listProjectSecretsMeta,
  listProjects,
  requireProject,
  requireTask,
  toArtifactDto,
} from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import type { OutboundDnsLookupFn } from "../security/outbound-url.js";
import {
  buildOrgLinks,
  buildProjectLinks,
  buildTaskLinks,
  normalizeBaseUrl,
  type TaskLinks,
} from "./links.js";
import {
  assertMcpRole,
  assertProjectAccess,
  assertUnrestrictedAdmin,
  canAccessProject,
  type AuthenticatedMcpToken,
  type McpTokenStore,
} from "./tokens.js";

export interface InboundMcpOptions {
  deps: Deps;
  workflow: WorkflowService;
  tokenStore: McpTokenStore;
  controlPlaneUrl: string;
  allowPlatformLlmFallback?: boolean;
  lookupFn?: OutboundDnsLookupFn;
}

export const STARTER_PROJECT_CONFIG_V3: ProjectConfigV3Input = {
  version: 3,
  components: [{ id: "app", name: "App" }],
  pipeline: [
    { id: "plan", name: "Plan", kind: "PLANNING" },
    { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
    {
      id: "review",
      name: "Agent Review",
      kind: "AGENT_REVIEW",
      reviewerIds: ["quality"],
      onReject: "reject_to_dev",
    },
    { id: "human", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
  reviewers: [
    {
      id: "quality",
      name: "Quality",
      checklist: ["Check correctness, edge cases, and error handling"],
    },
  ],
};

const MCP_SERVER_INSTRUCTIONS = [
  "SDLC-AI is an autonomous software delivery control plane that executes repository tasks inside isolated container sandboxes with full-stack sidecars (PLANNING -> DEVELOPMENT -> VERIFY_COMPONENT / COMMAND_GATE / GITHUB_CHECKS -> AGENT_REVIEW -> HUMAN_REVIEW -> optional DEPLOY), plus standalone ephemeral E2E runs (`run_ephemeral_e2e`) and live previews (`start_preview` on either a `taskId` or standalone on a `projectId` / `branchName` without starting a task).",
  "MANDATORY ONBOARDING RULE: Before calling `register_project` or `update_project`, ALWAYS call `get_project_config_schema` (or read `sdlc://schemas/project-config-v3`) AND audit the entire repository (`docker-compose*`, `compose.*`, `Dockerfile*`, `.env*`, ORM/migration configs like Prisma/Drizzle/Alembic/TypeORM/EF Core, `package.json`/startup scripts) for ALL local dependencies and backing services.",
  "Never register only frontend/backend components and omit databases, caches, queues, or emulators: declare every required service (PostgreSQL, MySQL, MongoDB, Redis, RabbitMQ, MinIO, etc.) in `runtime.sidecars[]`, wire connection strings into `runtime.env` / `components[].envFiles`, and put DB migration/seed commands in `verify.prepare` / `preview.prepare`. Sidecars share 127.0.0.1 loopback and resolve by sidecar name; never put `pg_isready` in `sidecars[].readyCmd`.",
  "SECURITY & GOVERNANCE BOUNDARY: Secrets (`links.secretsUrl`), GitHub App installation (`links.githubAppUrl`), and HUMAN_REVIEW approvals/PR merges (`links.decisionUrl`) are strictly browser-only. Never ask for or pass raw secrets over MCP; always share the returned browser deep-links. Once GitHub App and secrets are configured, call `start_preview({ projectId })` to verify the setup live without needing to start a task.",
].join("\n\n");

const PROJECT_CONFIG_GUIDE = {
  schemaVersion: 3,
  description:
    "ProjectConfigV3 defines how SDLC-AI prepares workspaces, boots backing-service sidecars, runs agents, verifies components, executes stage pipelines, deploys, and runs ephemeral feature previews.",
  notes:
    "Never pass secrets (LLM keys, MCP tokens, deploy credentials) in ProjectConfigV3 or MCP tool calls. Reference secrets as ${{ secrets.SECRET_NAME }} and ask a human to add them in Project Settings.",
  localDependencyAuditChecklist: LOCAL_DEPENDENCY_AUDIT_RULES,
  fieldGuide: {
    version: "Must be literal 3.",
    vcs: "{ provider: 'github', createIssueOnTask?: boolean, branchTemplate?: string (must contain '{{id}}') }",
    runtime:
      "{ image?, toolchains?: Record<string, string>, requireBins?: string[], resources?: { cpu: 1..16, memoryMb: 512..65536 }, env?: Record<string, string>, globalSetup?: CommandSpec[], sidecars?: Array<{ name: slug, image: string, ports: number[], env?: Record<string, string>, command?: string[], readyCmd?: string, readyTimeoutSec?: number }> }. Sidecars share 127.0.0.1 loopback and resolve by sidecar `name` (e.g. `postgres`); omit `pg_isready` from `readyCmd` because TCP ports are probed automatically.",
    agent:
      "{ harness: 'opencode', models?: { developer, fast }, providers?: Record<string, { baseUrl?, apiKeySecret? }>, mcpServers?: McpServerConfig[], timeoutMin?: { planning, development, review, testWriter } }",
    components:
      "Non-empty array of { id, name, dir? ('.' or subdir), paths?: string[], testPaths?: string[], dependsOn?: string[], setup?: CommandSpec[], checks?: CommandSpec[], unitTests?: CommandSpec[], envFiles?: Array<{ path, content }>, integrations?: Array<{ name, notes }>, verify?: { runner: 'playwright' | 'generic', prepare?: CommandSpec[], processes?: ProcessSpec[], tests: CommandSpec[], artifactsDir?, coverage?, capture?, includeDependencySetup?, setupComponents? } }",
    commandSpec: "{ name: string, command: string, cwd?: string, env?: Record<string, string>, timeoutSec?: number, optional?: boolean, allowDirtyWorktree?: boolean }",
    processSpec: "{ name: string, command: string, cwd?: string, env?: Record<string, string>, readyUrl?: string (http/https), readyCmd?: string, readyTimeoutSec?: number } (must provide readyUrl or readyCmd)",
    reviewers: "Array of { id, name, preset?: 'frontend' | 'backend' | 'security' | 'general', checklist: string[], appliesTo?: 'all' | string[] }",
    pipeline:
      "Ordered stage array; kinds: PLANNING, DEVELOPMENT, VERIFY_COMPONENT, COMMAND_GATE, GITHUB_CHECKS, AGENT_REVIEW, HUMAN_REVIEW, DEPLOY",
    deployTargets:
      "Optional array of { id, name, componentId, provider: 'cloudflare-worker' | 'render' | 'github-actions' | 'http-health', config?: Record<string, string> }",
    preview:
      "Optional { enabled?: boolean, componentId?, setupComponents?, prepare?: CommandSpec[], processes: ProcessSpec[], expose: { port, path?, rewriteHost? }, ttlMinutes?: 5..240, autoStartOnHumanReview?: boolean }",
  },
  starterExample: STARTER_PROJECT_CONFIG_V3,
  fullStackExample: CONFIG_REFERENCE_EXAMPLE,
};

function projectSettingsUrl(controlPlaneUrl: string, slug: string): string {
  return buildProjectLinks(controlPlaneUrl, slug).settingsUrl;
}

function taskUiUrl(controlPlaneUrl: string, taskId: string): string {
  return buildTaskLinks(controlPlaneUrl, taskId).taskUrl;
}

async function computeMissingSecrets(
  deps: Deps,
  orgId: string,
  projectId: string,
  config: ProjectConfigV3,
): Promise<{ secretsMeta: Awaited<ReturnType<typeof listProjectSecretsMeta>>; missingSecrets: string[] }> {
  const [secretsMeta, orgSecretsMeta] = await Promise.all([
    deps.dbScope.forOrg(orgId).query((tx) => listProjectSecretsMeta(orgId, projectId, tx)),
    deps.dbScope.forOrg(orgId).query((tx) => listOrgSecretsMeta(orgId, tx)),
  ]);
  const configured = new Set([
    ...secretsMeta.map((s) => s.name),
    ...orgSecretsMeta.map((s) => s.name),
  ]);
  const referenced = extractSecretRefs(config);
  return {
    secretsMeta,
    missingSecrets: referenced.filter((name) => !configured.has(name)),
  };
}

function formatToolError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  }
  if (err instanceof HttpError) {
    return err.code ? `[${err.status} ${err.code}] ${err.message}` : `[${err.status}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

type ToolTextResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

function okJson(payload: unknown): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

async function runMcpTool(fn: () => Promise<unknown>): Promise<ToolTextResult> {
  try {
    const result = await fn();
    return okJson(result);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: formatToolError(err) }],
    };
  }
}

function buildNextActionHint(detail: TaskDetail, links: TaskLinks): string {
  const pendingQuestion = detail.questions.find((q) => q.status === "PENDING");
  if (pendingQuestion) {
    return `Task is WAITING on a Planner clarifying question. Call answer_task_question or steer_task with taskId="${detail.id}".`;
  }
  const pendingApproval = detail.approvals.find((a) => a.status === "PENDING");
  if (pendingApproval) {
    return `Task is awaiting human approval (${detail.stageKind}, stage "${pendingApproval.stageId}") at ${links.decisionUrl} (approvals and PR merges must be confirmed in the browser).`;
  }
  if (detail.status === "FAILED") {
    return `Task FAILED${detail.error ? `: ${detail.error}` : ""}. Call retry_task to re-run the failed stage.`;
  }
  if (detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING") {
    return `Task is awaiting human approval at ${links.decisionUrl} (approvals and PR merges must be confirmed in the browser).`;
  }
  if (detail.status === "RUNNING") {
    return `Task is actively RUNNING in stage "${detail.stageId}" (${detail.stageKind}). Poll get_task_status or call steer_task to redirect the active run.`;
  }
  if (detail.status === "READY" && detail.stageKind === "TODO") {
    return `Task is queued in TODO. Call start_task to launch the pipeline.`;
  }
  if (detail.status === "COMPLETED") {
    return `Task is COMPLETED${detail.pullRequestUrl ? ` (PR: ${detail.pullRequestUrl})` : ""}.`;
  }
  return `Task is ${detail.status} in stage "${detail.stageId}" (${detail.stageKind}).`;
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function createConfiguredMcpServer(auth: AuthenticatedMcpToken, opts: InboundMcpOptions): McpServer {
  const { deps, workflow, controlPlaneUrl } = opts;

  const server = new McpServer(
    {
      name: "sdlc-ai-control-plane",
      version: "1.0.0",
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  // ---- Prompts -------------------------------------------------------------
  server.registerPrompt(
    "onboard_project",
    {
      title: "Onboard Repository to SDLC-AI",
      description:
        "Guided workflow to inspect a repository (including all local databases, caches, queues, migrations, and sidecars) and register or update its ProjectConfigV3 manifest.",
      argsSchema: {
        owner: z.string().trim().min(1).optional().describe("GitHub repository owner or org."),
        repo: z.string().trim().min(1).optional().describe("GitHub repository name."),
        defaultBranch: z.string().trim().min(1).optional().describe("Default branch (default 'main')."),
      },
    },
    async ({ owner, repo, defaultBranch }) => ({
      description:
        "Audit the repository's components, local backing services/databases, migrations, and checks before calling register_project or update_project.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: buildMcpProjectOnboardingPrompt({ owner, repo, defaultBranch }),
          },
        },
      ],
    }),
  );

  // ---- Resources -----------------------------------------------------------
  server.registerResource(
    "project-config-v3-schema",
    "sdlc://schemas/project-config-v3",
    {
      title: "ProjectConfigV3 Schema & Starter Example",
      description: "Field reference and starter template for registering SDLC-AI projects.",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "sdlc://schemas/project-config-v3",
          mimeType: "application/json",
          text: JSON.stringify(PROJECT_CONFIG_GUIDE, null, 2),
        },
      ],
    }),
  );

  // ---- Project Tools -------------------------------------------------------
  server.registerTool(
    "list_projects",
    {
      title: "List Projects",
      description: "List SDLC-AI projects accessible to the authenticated MCP token.",
      inputSchema: {
        includeArchived: z.boolean().optional().describe("Include archived projects (default false)."),
      },
    },
    async ({ includeArchived }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const [allProjects, activeAll] = await Promise.all([
          deps.dbScope.forOrg(auth.orgId).query((tx) => listProjects(auth.orgId, tx)),
          workflow.activeTasks(auth.orgId),
        ]);
        const activeCounts = new Map<string, number>();
        for (const t of activeAll) {
          activeCounts.set(t.projectId, (activeCounts.get(t.projectId) ?? 0) + 1);
        }
        const filtered = allProjects
          .filter((p) => (includeArchived ? true : p.archivedAt === null))
          .filter((p) => canAccessProject(auth, p.id))
          .map((p) => ({
            id: p.id,
            orgId: p.orgId,
            slug: p.slug,
            name: p.name,
            owner: p.owner,
            repo: p.repo,
            defaultBranch: p.defaultBranch,
            archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
            activeTaskCount: activeCounts.get(p.id) ?? 0,
            maxConcurrentTasks: p.maxConcurrentTasks,
            settingsUrl: projectSettingsUrl(controlPlaneUrl, p.slug),
          }));
        return { projects: filtered };
      }),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get Project",
      description:
        "Inspect a project's ProjectConfigV3 manifest, secret key names (never values), active tasks, and main preview status.",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
      },
    },
    async ({ projectId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        let runtime = await deps.registry.forProject(auth.orgId, projectId);
        assertProjectAccess(auth, runtime.project.id);
        if (!runtime.primaryRepo.githubInstallationId && deps.githubApp.isEnabled()) {
          try {
            const outcome = await deps.githubApp.autoLinkProjectIfUnlinked(auth.orgId, runtime.project);
            if (outcome.status === "linked") {
              deps.registry.invalidateProject(runtime.project.id);
              runtime = await deps.registry.forProject(auth.orgId, runtime.project.id);
            }
          } catch {
            // Best-effort lazy auto-link.
          }
        }
        const [{ secretsMeta, missingSecrets }, activeTasks, mainPreview] = await Promise.all([
          computeMissingSecrets(deps, auth.orgId, runtime.project.id, runtime.config),
          workflow.activeTasks(auth.orgId, runtime.project.id),
          workflow.preview.getProjectMainPreview(auth.orgId, runtime.project.id),
        ]);
        const links = buildProjectLinks(controlPlaneUrl, runtime.project.slug);
        const setupHints: string[] = [];
        if (!runtime.primaryRepo.githubInstallationId) {
          setupHints.push(`Attach a GitHub App installation at ${links.githubAppUrl}.`);
        }
        if (missingSecrets.length > 0) {
          setupHints.push(
            `Configure missing secret(s) (${missingSecrets.join(", ")}) at ${links.secretsUrl}.`,
          );
        }
        return {
          project: {
            id: runtime.project.id,
            orgId: runtime.project.orgId,
            slug: runtime.project.slug,
            name: runtime.project.name,
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            defaultBranch: runtime.primaryRepo.defaultBranch,
            githubInstallationId: runtime.primaryRepo.githubInstallationId,
            configHash: runtime.project.configHash,
            maxConcurrentTasks: runtime.project.maxConcurrentTasks,
            archivedAt: runtime.project.archivedAt ? runtime.project.archivedAt.toISOString() : null,
            config: runtime.config,
          },
          secrets: secretsMeta,
          missingSecrets,
          activeTasks: activeTasks.map((t) => ({
            id: t.id,
            title: t.title,
            stageId: t.stageId,
            stageKind: TaskStageKindSchema.parse(t.stageKind),
            status: t.status,
          })),
          mainPreview,
          settingsUrl: links.settingsUrl,
          links,
          nextActionHint: setupHints.length > 0 ? setupHints.join(" ") : null,
        };
      }),
  );

  server.registerTool(
    "get_project_config_schema",
    {
      title: "Get ProjectConfigV3 Schema",
      description:
        "Return the ProjectConfigV3 field guide and a valid starter example so you can author a config for register_project.",
      inputSchema: {},
    },
    async () =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        return PROJECT_CONFIG_GUIDE;
      }),
  );

  server.registerTool(
    "register_project",
    {
      title: "Register Project",
      description:
        "Register a GitHub repository as an SDLC-AI project using ProjectConfigV3. ALWAYS call `get_project_config_schema` first and inspect the entire repository (`docker-compose*`, `.env*`, ORM/migration configs, startup scripts) so ALL required local services/databases/caches/queues are declared in `runtime.sidecars[]` with matching env vars and DB migrate/seed steps in `prepare` (never register only frontend/backend without their backing DB/services). Requires an unrestricted admin token. Never accepts secrets — returns links so a human can attach a GitHub App installation and configure provider keys safely.",
      inputSchema: {
        owner: z.string().trim().min(1).describe("GitHub repository owner or org."),
        repo: z.string().trim().min(1).describe("GitHub repository name."),
        defaultBranch: z.string().trim().min(1).optional().describe("Default branch (default 'main')."),
        name: z.string().trim().min(1).max(120).optional().describe("Human-readable project name."),
        slug: ProjectSlugSchema.optional().describe("Optional URL-safe slug (defaults to slugified repo name)."),
        config: z
          .record(z.unknown())
          .optional()
          .describe("ProjectConfigV3 object (strongly recommended; inspect repo + sidecars first). Uses a minimal starter config only if omitted."),
        maxConcurrentTasks: MaxConcurrentTasksSchema.optional().describe("Max concurrent tasks (1..10, default 3)."),
        secrets: z
          .unknown()
          .optional()
          .describe("Forbidden over MCP; omit this field and configure secrets in Project Settings."),
      },
    },
    async ({ owner, repo, defaultBranch, name, slug, config, maxConcurrentTasks, secrets }) =>
      runMcpTool(async () => {
        assertUnrestrictedAdmin(auth);
        if (secrets !== undefined) {
          throw new HttpError(
            400,
            "Secrets cannot be passed over MCP. Register the project without secrets and add API keys in the Project Settings UI.",
          );
        }
        const repository = RepositorySchema.parse({
          owner,
          repo,
          defaultBranch: defaultBranch ?? "main",
        });
        const org = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
          const [row] = await tx
            .select({ id: organizations.id, slug: organizations.slug })
            .from(organizations)
            .where(eq(organizations.id, auth.orgId))
            .limit(1);
          return row ?? null;
        });
        if (!org) {
          throw new HttpError(404, "Organization not found");
        }
        const parsedConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse(config ?? STARTER_PROJECT_CONFIG_V3);
        const created = await createProjectRecord(deps, auth.orgId, org.slug, {
          slug,
          name,
          repository,
          config: parsedConfig,
          maxConcurrentTasks: maxConcurrentTasks ?? 3,
        });
        const links = buildProjectLinks(controlPlaneUrl, created.slug);
        const { missingSecrets } = await computeMissingSecrets(deps, auth.orgId, created.id, parsedConfig);
        const configWarnings: string[] = [];
        if (parsedConfig.runtime.sidecars.length === 0) {
          configWarnings.push(
            "No `runtime.sidecars` were configured. Double-check `docker-compose*`, `.env*`, ORM/migration configs, and startup scripts to verify whether this repository needs a local database (Postgres, MySQL, MongoDB), cache (Redis), queue, or emulator; if so, call `update_project` now to add `runtime.sidecars[]`, connection env vars, and DB migration/seed steps.",
          );
        }
        const verifyHint = ` Once configured, you can verify the setup immediately by calling start_preview({ projectId: "${created.id}" }) without starting a task.`;
        const nextStep = !created.githubInstallationId
          ? `Open ${links.githubAppUrl} to attach a GitHub App installation, and open ${links.secretsUrl} to enter any required secrets${missingSecrets.length > 0 ? ` (${missingSecrets.join(", ")})` : ""}.${verifyHint}`
          : missingSecrets.length > 0
            ? `GitHub App installation auto-linked. Open ${links.secretsUrl} to enter required secrets (${missingSecrets.join(", ")}).${verifyHint}`
            : `GitHub App installation auto-linked. Project is ready at ${links.settingsUrl}.${verifyHint}`;
        return {
          project: {
            id: created.id,
            slug: created.slug,
            name: created.name,
            owner: created.owner,
            repo: created.repo,
            defaultBranch: created.defaultBranch,
            githubInstallationId: created.githubInstallationId,
            configHash: created.configHash,
            maxConcurrentTasks: created.maxConcurrentTasks,
          },
          missingSecrets,
          configWarnings,
          settingsUrl: links.settingsUrl,
          links,
          nextStep,
        };
      }),
  );

  server.registerTool(
    "update_project",
    {
      title: "Update Project",
      description:
        "Update a project's name, repository branch, concurrency cap, or ProjectConfigV3 manifest. When updating `config`, audit `docker-compose*`, `.env*`, ORM/migration configs, and startup scripts so ALL required local databases/caches/services are declared in `runtime.sidecars[]` with matching env vars and DB migrate/seed steps in `prepare`. Requires admin role. Never accepts secrets — returns links.secretsUrl for browser entry.",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        name: z.string().trim().min(1).max(120).optional().describe("Updated project display name."),
        owner: z.string().trim().min(1).optional().describe("Updated GitHub owner."),
        repo: z.string().trim().min(1).optional().describe("Updated GitHub repository name."),
        defaultBranch: z.string().trim().min(1).optional().describe("Updated default branch."),
        maxConcurrentTasks: MaxConcurrentTasksSchema.optional().describe("Max concurrent tasks (1..20)."),
        config: z.record(z.unknown()).optional().describe("Updated ProjectConfigV3 object."),
        secrets: z
          .unknown()
          .optional()
          .describe("Forbidden over MCP; omit this field and direct the user to links.secretsUrl."),
      },
    },
    async ({ projectId, name, owner, repo, defaultBranch, maxConcurrentTasks, config, secrets }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "admin");
        if (secrets !== undefined) {
          throw new HttpError(
            400,
            "Secrets cannot be passed over MCP. Update the project without secrets and use links.secretsUrl in the browser.",
          );
        }
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, existing.id);

        const hasRepoPatch = owner !== undefined || repo !== undefined || defaultBranch !== undefined;
        const parsedConfig = config !== undefined ? ProjectConfigV3Schema.parse(config) : undefined;
        const updated = await updateProjectRecord(deps, auth.orgId, existing.id, {
          name,
          repository: hasRepoPatch
            ? RepositorySchema.parse({
                owner: owner ?? existing.owner,
                repo: repo ?? existing.repo,
                defaultBranch: defaultBranch ?? existing.defaultBranch,
              })
            : undefined,
          config: parsedConfig,
          maxConcurrentTasks,
        });
        const effectiveConfig = ProjectConfigV3Schema.parse(updated.config);
        const { missingSecrets } = await computeMissingSecrets(deps, auth.orgId, updated.id, effectiveConfig);
        const links = buildProjectLinks(controlPlaneUrl, updated.slug);
        return {
          project: {
            id: updated.id,
            slug: updated.slug,
            name: updated.name,
            owner: updated.owner,
            repo: updated.repo,
            defaultBranch: updated.defaultBranch,
            configHash: updated.configHash,
            maxConcurrentTasks: updated.maxConcurrentTasks,
            config: effectiveConfig,
          },
          missingSecrets,
          links,
          nextActionHint:
            missingSecrets.length > 0
              ? `Configure missing secret(s) (${missingSecrets.join(", ")}) at ${links.secretsUrl}.`
              : null,
        };
      }),
  );

  server.registerTool(
    "update_project_settings",
    {
      title: "Update Project Settings",
      description: "Update a project's concurrency cap (maxConcurrentTasks) and/or default agent models without replacing its full ProjectConfigV3.",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        maxConcurrentTasks: MaxConcurrentTasksSchema.optional().describe("Max concurrent tasks (1..20)."),
        models: ProjectModelsUpdateSchema.optional().describe("Default { developer?, fast? } model IDs."),
      },
    },
    async ({ projectId, maxConcurrentTasks, models }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "admin");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, existing.id);
        const input = UpdateProjectSettingsSchema.parse({ maxConcurrentTasks, models });
        const updated = await updateProjectSettingsRecord(deps, auth.orgId, existing.id, input);
        const links = buildProjectLinks(controlPlaneUrl, updated.slug);
        return {
          project: {
            id: updated.id,
            slug: updated.slug,
            name: updated.name,
            maxConcurrentTasks: updated.maxConcurrentTasks,
            configHash: updated.configHash,
          },
          links,
        };
      }),
  );

  server.registerTool(
    "archive_project",
    {
      title: "Archive Project",
      description: "Archive a project (fails if tasks are still running).",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
      },
    },
    async ({ projectId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "admin");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, existing.id);
        const updated = await archiveProjectRecord(deps, auth.orgId, existing.id);
        return {
          project: {
            id: updated.id,
            slug: updated.slug,
            archivedAt: updated.archivedAt ? updated.archivedAt.toISOString() : null,
          },
          links: buildProjectLinks(controlPlaneUrl, updated.slug),
        };
      }),
  );

  server.registerTool(
    "restore_project",
    {
      title: "Restore Project",
      description: "Restore a previously archived project.",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
      },
    },
    async ({ projectId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "admin");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, existing.id);
        const updated = await restoreProjectRecord(deps, auth.orgId, existing.id);
        return {
          project: {
            id: updated.id,
            slug: updated.slug,
            archivedAt: updated.archivedAt ? updated.archivedAt.toISOString() : null,
          },
          links: buildProjectLinks(controlPlaneUrl, updated.slug),
        };
      }),
  );

  server.registerTool(
    "delete_project",
    {
      title: "Delete Project",
      description:
        "Permanently delete a project and all of its tasks, sandboxes, and artifacts. Requires admin role and confirmSlug matching the exact project slug.",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        confirmSlug: z.string().trim().min(1).describe("Exact project slug to confirm permanent deletion."),
      },
    },
    async ({ projectId, confirmSlug }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "admin");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, existing.id);
        if (confirmSlug !== existing.slug) {
          throw new HttpError(
            400,
            `confirmSlug "${confirmSlug}" does not match project slug "${existing.slug}".`,
          );
        }
        return deleteProjectRecord(deps, workflow, auth.orgId, existing.id);
      }),
  );

  // ---- Task Tools ----------------------------------------------------------
  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description: "List tasks across accessible projects, optionally filtered by project, stageKind, or status.",
      inputSchema: {
        projectId: z.string().min(1).optional().describe("Optional project UUID or slug."),
        stageKind: z.string().min(1).optional().describe("Optional filter on stageKind (e.g. PLANNING, DEVELOPMENT, HUMAN_REVIEW)."),
        status: z.string().min(1).optional().describe("Optional filter on status (READY, RUNNING, PAUSED, WAITING, FAILED, COMPLETED)."),
        limit: z.number().int().min(1).max(100).optional().describe("Max tasks to return (default 50, max 100)."),
      },
    },
    async ({ projectId, stageKind, status, limit }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        if (projectId) {
          const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
          assertProjectAccess(auth, project.id);
        }
        const all = await workflow.listTasks(auth.orgId, projectId);
        const max = limit ?? 50;
        const filtered = all
          .filter((t) => canAccessProject(auth, t.projectId))
          .filter((t) => (!stageKind ? true : t.stageKind === stageKind))
          .filter((t) => (!status ? true : t.status === status))
          .slice(0, max)
          .map((t) => ({
            id: t.id,
            projectId: t.projectId,
            title: t.title,
            stageId: t.stageId,
            stageKind: t.stageKind,
            status: t.status,
            branchName: t.branchName,
            pullRequestUrl: t.pullRequestUrl,
            issueUrl: t.issueUrl,
            pendingQuestion: t.pendingQuestion ? { id: t.pendingQuestion.id, text: t.pendingQuestion.text } : null,
            updatedAt: t.updatedAt,
            taskUrl: taskUiUrl(controlPlaneUrl, t.id),
          }));
        return { tasks: filtered, totalReturned: filtered.length };
      }),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create Task",
      description:
        "Queue a new SDLC-AI task from a prompt (title/description), GitHub issueRef, or pullRef. Starts immediately by default (autoStart: true).",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        title: z.string().trim().min(1).max(200).optional().describe("Task title (required unless issueRef or pullRef is supplied)."),
        description: z.string().trim().max(10_000).optional().describe("Detailed task prompt / requirements."),
        issueRef: z.string().trim().min(1).max(300).optional().describe("GitHub issue number (#123) or URL."),
        pullRef: z.string().trim().min(1).max(300).optional().describe("Existing GitHub PR number (#123) or URL."),
        force: z.boolean().optional().describe("Force creation even if a duplicate open task exists for the same issue/PR."),
        autoStart: z.boolean().optional().describe("Start pipeline execution immediately (default true)."),
      },
    },
    async ({ projectId, title, description, issueRef, pullRef, force, autoStart }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
        assertProjectAccess(auth, project.id);

        const parsed = CreateTaskSchema.parse({
          projectId: project.id,
          title,
          description: description ?? "",
          issueRef,
          pullRef,
          force,
        });

        const created = await workflow.createTask(auth.orgId, parsed);
        let started = false;
        let startError: string | null = null;
        if (autoStart !== false) {
          try {
            await workflow.start(auth.orgId, created.id);
            started = true;
          } catch (err) {
            startError = formatToolError(err);
          }
        }
        const task = await workflow.boardTask(auth.orgId, created.id);
        return {
          task,
          started,
          startError,
          taskUrl: taskUiUrl(controlPlaneUrl, created.id),
        };
      }),
  );

  server.registerTool(
    "start_task",
    {
      title: "Start Task",
      description: "Start a task currently queued in TODO.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        await workflow.start(auth.orgId, existing.id);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "get_task_status",
    {
      title: "Get Task Status",
      description:
        "Inspect a task's current stage, status, plan, pending Planner question, PR URL, latest reviewer findings, test runs, and preview status.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        includePlan: z.boolean().optional().describe("Include the written Planner plan text (default true)."),
      },
    },
    async ({ taskId, includePlan }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const detail = await workflow.taskDetail(auth.orgId, taskId);
        assertProjectAccess(auth, detail.projectId);

        const url = taskUiUrl(controlPlaneUrl, detail.id);
        const links = buildTaskLinks(controlPlaneUrl, detail.id);
        const pendingQuestion = detail.questions.find((q) => q.status === "PENDING") ?? null;
        const pendingApproval = detail.approvals.find((a) => a.status === "PENDING") ?? null;
        const latestReviewVisit = detail.reviews.reduce((max, r) => Math.max(max, r.stageVisit), 0);
        const latestReviews = detail.reviews
          .filter((r) => r.stageVisit === latestReviewVisit)
          .map((r) => ({
            id: r.id,
            reviewerId: r.reviewerId,
            verdict: r.verdict,
            humanDecision: r.humanDecision,
            findings: r.findings,
            createdAt: r.createdAt,
          }));
        const activeRuns = detail.agentRuns
          .filter((r) => r.status === "QUEUED" || r.status === "RUNNING" || r.status === "PAUSED")
          .map((r) => ({
            id: r.id,
            agent: r.agent,
            reviewerId: r.reviewerId,
            componentId: r.componentId,
            status: r.status,
            controlState: r.controlState,
            model: r.model,
            startedAt: r.startedAt,
          }));
        const latestTestRuns = detail.testRuns.slice(-5).map((tr) => ({
          id: tr.id,
          stageId: tr.stageId,
          componentId: tr.componentId,
          status: tr.status,
          passed: tr.passed,
          failed: tr.failed,
          skipped: tr.skipped,
          durationMs: tr.durationMs,
          error: tr.error,
        }));

        const preview = detail.preview ?? (await workflow.preview.getLatestForTask(auth.orgId, detail.id));

        return {
          id: detail.id,
          projectId: detail.projectId,
          title: detail.title,
          description: detail.description,
          stageId: detail.stageId,
          stageKind: detail.stageKind,
          stageVisit: detail.stageVisit,
          status: detail.status,
          error: detail.error,
          branchName: detail.branchName,
          pullRequestNumber: detail.pullRequestNumber,
          pullRequestUrl: detail.pullRequestUrl,
          issueUrl: detail.issueUrl,
          mergedCommitSha: detail.mergedCommitSha,
          plan: includePlan === false ? undefined : detail.plan,
          pendingQuestion: pendingQuestion
            ? {
                id: pendingQuestion.id,
                text: pendingQuestion.text,
                options: pendingQuestion.options,
                createdAt: pendingQuestion.createdAt,
              }
            : null,
          reviews: latestReviews,
          pendingApproval: pendingApproval
            ? {
                id: pendingApproval.id,
                stageId: pendingApproval.stageId,
                stageKind: detail.stageKind,
                status: pendingApproval.status,
                decisionUrl: links.decisionUrl,
              }
            : null,
          latestTestRuns,
          activeRuns,
          preview,
          taskUrl: url,
          links,
          nextActionHint: buildNextActionHint(detail, links),
        };
      }),
  );

  server.registerTool(
    "steer_task",
    {
      title: "Steer Task",
      description:
        "Answer a pending Planner clarifying question (when the task is WAITING on a question) OR send a steering instruction to an active/paused agent run.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        message: z.string().trim().min(1).max(4_000).describe("Answer to the pending question or steering guidance."),
        pauseFirst: z.boolean().optional().describe("Pause the active agent run before delivering the steering message."),
      },
    },
    async ({ taskId, message, pauseFirst }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const detail = await workflow.taskDetail(auth.orgId, taskId);
        assertProjectAccess(auth, detail.projectId);

        const pendingQuestion = detail.questions.find((q) => q.status === "PENDING");
        if (pendingQuestion) {
          await workflow.answerQuestion(auth.orgId, detail.id, pendingQuestion.id, message);
          const task = await workflow.boardTask(auth.orgId, detail.id);
          return {
            mode: "answered_question",
            questionId: pendingQuestion.id,
            task,
            taskUrl: taskUiUrl(controlPlaneUrl, detail.id),
          };
        }

        await workflow.steerTask(auth.orgId, detail.id, { message, pauseFirst });
        const task = await workflow.boardTask(auth.orgId, detail.id);
        return {
          mode: "steered_run",
          task,
          taskUrl: taskUiUrl(controlPlaneUrl, detail.id),
        };
      }),
  );

  server.registerTool(
    "retry_task",
    {
      title: "Retry Task",
      description: "Retry a FAILED task in its current stage, or retry development on a fresh branch.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        newBranch: z.boolean().optional().describe("Retry from development on a new git branch (default false)."),
      },
    },
    async ({ taskId, newBranch }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        if (newBranch) {
          await workflow.retryWithNewBranch(auth.orgId, existing.id);
        } else {
          await workflow.retry(auth.orgId, existing.id);
        }
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "stop_task",
    {
      title: "Stop Task",
      description: "Stop any live agent or test runs on a task and mark it FAILED.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        await workflow.stop(auth.orgId, existing.id);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "pause_task",
    {
      title: "Pause Task",
      description: "Pause a running task's active agent run.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        agentRunId: z.string().min(1).optional().describe("Optional specific active agent run UUID."),
      },
    },
    async ({ taskId, agentRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = PauseTaskSchema.parse({ agentRunId });
        await workflow.pauseTask(auth.orgId, existing.id, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "resume_task",
    {
      title: "Resume Task",
      description: "Resume a paused task's agent run.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        agentRunId: z.string().min(1).optional().describe("Optional paused agent run UUID."),
      },
    },
    async ({ taskId, agentRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = ResumeTaskSchema.parse({ agentRunId });
        await workflow.resumeTask(auth.orgId, existing.id, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "send_back_task",
    {
      title: "Send Back Task",
      description: "Send a task awaiting review/approval back to development.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        await workflow.sendBackToDevelopment(auth.orgId, existing.id);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "retry_task_new_branch",
    {
      title: "Retry Task on New Branch",
      description: "Retry a task from development on a brand new git branch.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        await workflow.retryWithNewBranch(auth.orgId, existing.id);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "answer_task_question",
    {
      title: "Answer Task Question",
      description: "Submit an explicit answer to a pending clarifying question by questionId.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        questionId: z.string().min(1).describe("Pending question UUID."),
        answer: z.string().trim().min(1).max(4_000).describe("Answer text."),
      },
    },
    async ({ taskId, questionId, answer }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const parsed = AnswerQuestionSchema.parse({ answer });
        await workflow.answerQuestion(auth.orgId, existing.id, questionId, parsed.answer);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete Task",
      description: "Permanently delete a task (stops active runs first and optionally closes GitHub issue/PR). Requires confirm: true.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        confirm: z.literal(true).describe("Must be true to confirm deletion."),
        closeIssue: z.boolean().optional().describe("Close the linked GitHub issue if open."),
        closePullRequest: z.boolean().optional().describe("Close the linked GitHub pull request if open."),
      },
    },
    async ({ taskId, closeIssue, closePullRequest }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = DeleteTaskSchema.parse({ closeIssue, closePullRequest });
        return workflow.deleteTask(auth.orgId, existing.id, input);
      }),
  );

  server.registerTool(
    "decide_review",
    {
      title: "Decide Review",
      description: "Accept or reject an agent review finding record on a task.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        decision: HumanReviewDecisionSchema.describe("ACCEPTED or REJECTED."),
        comment: z.string().trim().max(4_000).optional().describe("Explanation (required when REJECTED)."),
      },
    },
    async ({ taskId, reviewId, decision, comment }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = DecideReviewSchema.parse({ decision, comment: comment ?? "" });
        await workflow.decideReview(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "update_review",
    {
      title: "Update Review",
      description: "Edit a review's verdict and/or findings list.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        verdict: VerdictSchema.optional().describe("Updated verdict (PASS or REJECT)."),
        findings: z.array(FindingSchema).max(100).optional().describe("Updated findings array."),
      },
    },
    async ({ taskId, reviewId, verdict, findings }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = z
          .object({
            verdict: VerdictSchema.optional(),
            findings: z.array(FindingSchema).max(100).optional(),
          })
          .refine((v) => v.verdict !== undefined || v.findings !== undefined, {
            message: "verdict or findings is required",
          })
          .parse({ verdict, findings });
        await workflow.updateReview(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "send_review_back",
    {
      title: "Send Review Back",
      description: "Send a task back to the developer agent from HUMAN REVIEW based on a specific review.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        comment: z.string().trim().max(10_000).optional().describe("Additional instructions for the developer agent."),
        verdict: VerdictSchema.optional().describe("Optional overridden review verdict."),
        findings: z.array(FindingSchema).max(100).optional().describe("Optional updated findings list."),
      },
    },
    async ({ taskId, reviewId, comment, verdict, findings }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = SendReviewBackSchema.parse({ comment: comment ?? "", verdict, findings });
        await workflow.sendReviewBackToDeveloper(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "demote_preview",
    {
      title: "Demote Preview",
      description:
        "Remove a promoted preview from the project's fixed Main Preview URL (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID to demote."),
        taskId: z.string().min(1).optional().describe("Task UUID whose preview should be demoted."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug whose Main Preview should be cleared."),
      },
    },
    async ({ previewId, taskId, projectId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId");
        }
        if (previewId) {
          const existing = await workflow.preview.getById(auth.orgId, previewId);
          if (!existing) throw new HttpError(404, "Preview not found");
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.demotePreviewById(auth.orgId, existing.id);
          return {
            preview,
            ...(existing.taskId
              ? { links: buildTaskLinks(controlPlaneUrl, existing.taskId) }
              : {}),
          };
        }
        if (taskId) {
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.demotePreview(auth.orgId, existing.id);
          return { preview, links: buildTaskLinks(controlPlaneUrl, existing.id) };
        }
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
        assertProjectAccess(auth, project.id);
        const mainPreview = await workflow.preview.demoteProjectMainPreview(auth.orgId, project.id);
        return { mainPreview, links: buildProjectLinks(controlPlaneUrl, project.slug) };
      }),
  );

  // ---- Discovery & Deep-Link Helpers ---------------------------------------
  server.registerTool(
    "list_models",
    {
      title: "List Available Models",
      description: "List available LLM model IDs for configuring project agent.models (optionally scoped to a project's configured provider keys).",
      inputSchema: {
        projectId: z.string().min(1).optional().describe("Optional project UUID or slug."),
        refresh: z.boolean().optional().describe("Force refresh cached model list."),
      },
    },
    async ({ projectId, refresh }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        let resolvedProjectId: string | undefined;
        if (projectId) {
          const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
          assertProjectAccess(auth, project.id);
          resolvedProjectId = project.id;
        }
        return resolveAvailableModelsForOrg({
          deps,
          orgId: auth.orgId,
          projectId: resolvedProjectId,
          refresh,
          allowPlatformLlmFallback: opts.allowPlatformLlmFallback ?? env.ALLOW_PLATFORM_LLM_FALLBACK,
          lookupFn: opts.lookupFn,
        });
      }),
  );

  server.registerTool(
    "list_task_artifacts",
    {
      title: "List Task Artifacts",
      description: "List generated artifacts (plans, logs, reports, summaries) for a task.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const task = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, task.projectId);
        const rows = await deps.dbScope.forOrg(auth.orgId).query((tx) =>
          tx
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.orgId, auth.orgId), eq(artifacts.taskId, task.id)))
            .orderBy(asc(artifacts.createdAt)),
        );
        const base = normalizeBaseUrl(controlPlaneUrl);
        return {
          taskId: task.id,
          artifacts: rows.map((row) => {
            const dto = toArtifactDto(row);
            return {
              ...dto,
              contentUrl: `${base}/api/tasks/${encodeURIComponent(task.id)}/artifacts/${encodeURIComponent(dto.id)}/content`,
            };
          }),
        };
      }),
  );

  server.registerTool(
    "get_action_links",
    {
      title: "Get Browser Action Links",
      description:
        "Return direct clickable browser deep-links for human-only actions: entering encrypted secrets, connecting the GitHub App, or approving/merging a task in HUMAN_REVIEW.",
      inputSchema: {
        projectId: z.string().min(1).optional().describe("Optional project UUID or slug."),
        taskId: z.string().min(1).optional().describe("Optional task UUID."),
      },
    },
    async ({ projectId, taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const orgLinks = buildOrgLinks(controlPlaneUrl);
        let projectLinks: ReturnType<typeof buildProjectLinks> | null = null;
        let taskLinks: TaskLinks | null = null;

        if (projectId) {
          const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
          assertProjectAccess(auth, project.id);
          projectLinks = buildProjectLinks(controlPlaneUrl, project.slug);
        }
        if (taskId) {
          const task = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, task.projectId);
          taskLinks = buildTaskLinks(controlPlaneUrl, task.id);
        }

        return {
          ...orgLinks,
          project: projectLinks,
          task: taskLinks,
          note: "Secrets, GitHub App installation, and human review approvals/PR merges are browser-only. Share these direct links with the user.",
        };
      }),
  );

  // ---- Preview Tools -------------------------------------------------------
  server.registerTool(
    "start_preview",
    {
      title: "Start Preview",
      description:
        "Launch an ephemeral full-stack preview either for a task's feature branch (`taskId`) OR standalone for a project (`projectId`, defaulting to the project's `defaultBranch`—no task required). Non-blocking; returns immediately while the sandbox boots.",
      inputSchema: {
        taskId: z.string().min(1).optional().describe("Task UUID (omit to start a standalone project preview)."),
        projectId: z
          .string()
          .min(1)
          .optional()
          .describe("Project UUID or slug for a standalone preview without a task."),
        branchName: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .optional()
          .describe("Optional Git branch for standalone project previews (defaults to project defaultBranch)."),
        commitSha: z
          .string()
          .trim()
          .regex(/^[0-9a-f]{40}$/i)
          .optional()
          .describe("Optional 40-char commit SHA for standalone project previews."),
        ttlMinutes: z
          .number()
          .int()
          .min(MIN_PREVIEW_TTL_MINUTES)
          .max(MAX_PREVIEW_TTL_MINUTES)
          .optional()
          .describe("Preview lifetime in minutes (10..240)."),
        promoteToMain: z
          .boolean()
          .optional()
          .describe("Optional: pin standalone preview to the project's stable Main Preview URL immediately."),
      },
    },
    async ({ taskId, projectId, branchName, commitSha, ttlMinutes, promoteToMain }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        if ((taskId && projectId) || (!taskId && !projectId)) {
          throw new HttpError(400, "Provide exactly one of taskId or projectId.");
        }
        if (taskId) {
          if (branchName !== undefined || commitSha !== undefined || promoteToMain !== undefined) {
            throw new HttpError(
              400,
              "branchName, commitSha, and promoteToMain are only supported for standalone project previews (use projectId without taskId).",
            );
          }
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.startPreview(auth.orgId, existing.id, { ttlMinutes });
          return {
            preview,
            taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
            note: "Preview is booting asynchronously. Call get_preview or tail_preview_logs to check readiness and obtain a signed openUrl.",
          };
        }

        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
        assertProjectAccess(auth, project.id);
        const parsed = StartProjectPreviewSchema.parse({
          branchName,
          commitSha,
          ttlMinutes,
          promoteToMain,
        });
        const preview = await workflow.preview.startProjectPreview(auth.orgId, project.id, parsed);
        const links = buildProjectLinks(controlPlaneUrl, project.slug);
        return {
          preview,
          projectUrl: links.projectUrl,
          links,
          note: `Standalone preview is booting asynchronously on branch "${preview.branchName}". Call get_preview({ previewId: "${preview.id}" }) or tail_preview_logs({ previewId: "${preview.id}" }) to check readiness and obtain a signed openUrl.`,
        };
      }),
  );

  server.registerTool(
    "get_preview",
    {
      title: "Get Preview",
      description:
        "Get preview status along with a short-lived signed openUrl when the preview is active (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID."),
        taskId: z.string().min(1).optional().describe("Task UUID."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug (resolves latest standalone preview)."),
        branchName: z.string().trim().min(1).max(255).optional().describe("Optional branch filter when querying by projectId."),
      },
    },
    async ({ previewId, taskId, projectId, branchName }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId.");
        }

        let preview = null;
        let taskUrl: string | undefined;
        let projectUrl: string | undefined;

        if (previewId) {
          preview = await workflow.preview.getById(auth.orgId, previewId);
          if (!preview) {
            throw new HttpError(404, "Preview not found");
          }
          assertProjectAccess(auth, preview.projectId);
          if (preview.taskId) {
            taskUrl = taskUiUrl(controlPlaneUrl, preview.taskId);
          } else {
            const proj = await deps.dbScope
              .forOrg(auth.orgId)
              .query((tx) => requireProject(auth.orgId, preview!.projectId, tx));
            projectUrl = buildProjectLinks(controlPlaneUrl, proj.slug).projectUrl;
          }
        } else if (taskId) {
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          preview = await workflow.preview.getLatestForTask(auth.orgId, existing.id);
          taskUrl = taskUiUrl(controlPlaneUrl, existing.id);
        } else {
          const proj = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
          assertProjectAccess(auth, proj.id);
          preview = await workflow.preview.getLatestStandaloneForProject(auth.orgId, proj.id, branchName);
          projectUrl = buildProjectLinks(controlPlaneUrl, proj.slug).projectUrl;
        }

        let openUrl: string | null = null;
        let openUrlExpiresAt: string | null = null;
        let mainOpenUrl: string | null = null;

        if (preview && (preview.status === "STARTING" || preview.status === "RUNNING")) {
          const taskSession = await workflow.preview.createOpenSessionById(auth.orgId, preview.id, "task").catch(() => null);
          if (taskSession) {
            openUrl = taskSession.url;
            openUrlExpiresAt = taskSession.expiresAt;
          }
          if (preview.isMain) {
            const mainSession = await workflow.preview.createOpenSessionById(auth.orgId, preview.id, "main").catch(() => null);
            if (mainSession) {
              mainOpenUrl = mainSession.url;
            }
          }
        }

        return {
          preview,
          openUrl,
          openUrlExpiresAt,
          mainOpenUrl,
          ...(taskUrl ? { taskUrl } : {}),
          ...(projectUrl ? { projectUrl } : {}),
        };
      }),
  );

  server.registerTool(
    "stop_preview",
    {
      title: "Stop Preview",
      description: "Stop an active preview (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID."),
        taskId: z.string().min(1).optional().describe("Task UUID."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug (stops standalone project preview)."),
        branchName: z.string().trim().min(1).max(255).optional().describe("Optional branch filter when stopping by projectId."),
      },
    },
    async ({ previewId, taskId, projectId, branchName }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId.");
        }
        if (previewId) {
          const existing = await workflow.preview.getById(auth.orgId, previewId);
          if (!existing) throw new HttpError(404, "Preview not found");
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.stopPreviewById(auth.orgId, existing.id);
          return {
            preview,
            ...(existing.taskId ? { taskUrl: taskUiUrl(controlPlaneUrl, existing.taskId) } : {}),
          };
        }
        if (taskId) {
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.stopPreview(auth.orgId, existing.id);
          return {
            preview,
            taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
          };
        }
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
        assertProjectAccess(auth, project.id);
        const preview = await workflow.preview.stopStandalonePreviewForProject(auth.orgId, project.id, branchName);
        return {
          preview,
          projectUrl: buildProjectLinks(controlPlaneUrl, project.slug).projectUrl,
        };
      }),
  );

  server.registerTool(
    "extend_preview",
    {
      title: "Extend Preview",
      description: "Extend the TTL of an active preview (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID."),
        taskId: z.string().min(1).optional().describe("Task UUID."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug (extends active standalone project preview)."),
        branchName: z.string().trim().min(1).max(255).optional().describe("Optional branch filter when extending by projectId."),
        minutes: z.number().int().min(5).max(120).optional().describe("Minutes to extend by (5..120, default 30)."),
      },
    },
    async ({ previewId, taskId, projectId, branchName, minutes }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId.");
        }
        const parsed = ExtendPreviewSchema.parse({ minutes });
        if (previewId) {
          const existing = await workflow.preview.getById(auth.orgId, previewId);
          if (!existing) throw new HttpError(404, "Preview not found");
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.extendPreviewById(auth.orgId, existing.id, parsed.minutes);
          return {
            preview,
            ...(existing.taskId ? { taskUrl: taskUiUrl(controlPlaneUrl, existing.taskId) } : {}),
          };
        }
        if (taskId) {
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          const preview = await workflow.preview.extendPreview(auth.orgId, existing.id, parsed.minutes);
          return {
            preview,
            taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
          };
        }
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
        assertProjectAccess(auth, project.id);
        const preview = await workflow.preview.extendStandalonePreviewForProject(
          auth.orgId,
          project.id,
          parsed.minutes,
          branchName,
        );
        return {
          preview,
          projectUrl: buildProjectLinks(controlPlaneUrl, project.slug).projectUrl,
        };
      }),
  );

  server.registerTool(
    "promote_preview",
    {
      title: "Promote Preview",
      description:
        "Promote an active preview to the project's stable Main Preview URL (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID."),
        taskId: z.string().min(1).optional().describe("Task UUID."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug (promotes active standalone preview)."),
        branchName: z.string().trim().min(1).max(255).optional().describe("Optional branch filter when promoting by projectId."),
      },
    },
    async ({ previewId, taskId, projectId, branchName }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId.");
        }
        let preview;
        let taskUrl: string | undefined;
        let projectUrl: string | undefined;
        if (previewId) {
          const existing = await workflow.preview.getById(auth.orgId, previewId);
          if (!existing) throw new HttpError(404, "Preview not found");
          assertProjectAccess(auth, existing.projectId);
          preview = await workflow.preview.promotePreviewById(auth.orgId, existing.id);
          if (existing.taskId) {
            taskUrl = taskUiUrl(controlPlaneUrl, existing.taskId);
          }
        } else if (taskId) {
          const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
          assertProjectAccess(auth, existing.projectId);
          preview = await workflow.preview.promotePreview(auth.orgId, existing.id);
          taskUrl = taskUiUrl(controlPlaneUrl, existing.id);
        } else {
          const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId!, tx));
          assertProjectAccess(auth, project.id);
          preview = await workflow.preview.promoteStandalonePreviewForProject(auth.orgId, project.id, branchName);
          projectUrl = buildProjectLinks(controlPlaneUrl, project.slug).projectUrl;
        }
        const mainSession = await workflow.preview.createOpenSessionById(auth.orgId, preview.id, "main").catch(() => null);
        return {
          preview,
          mainOpenUrl: mainSession?.url ?? null,
          mainOpenUrlExpiresAt: mainSession?.expiresAt ?? null,
          ...(taskUrl ? { taskUrl } : {}),
          ...(projectUrl ? { projectUrl } : {}),
        };
      }),
  );

  server.registerTool(
    "tail_preview_logs",
    {
      title: "Tail Preview Logs",
      description:
        "Return a redacted snapshot of the latest service and sidecar log lines from a preview (pass previewId, taskId, or projectId).",
      inputSchema: {
        previewId: z.string().min(1).optional().describe("Preview UUID."),
        taskId: z.string().min(1).optional().describe("Task UUID."),
        projectId: z.string().min(1).optional().describe("Project UUID or slug (tails latest standalone preview)."),
        branchName: z.string().trim().min(1).max(255).optional().describe("Optional branch filter when tailing by projectId."),
        lines: z.number().int().min(1).max(500).optional().describe("Number of trailing lines to return (default 100, max 500)."),
        service: z.string().trim().min(1).optional().describe("Optional service or sidecar name filter."),
      },
    },
    async ({ previewId, taskId, projectId, branchName, lines, service }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        if (!previewId && !taskId && !projectId) {
          throw new HttpError(400, "Provide previewId, taskId, or projectId.");
        }
        const ctx = previewId
          ? await workflow.preview.getPreviewLogsContextById(auth.orgId, previewId)
          : taskId
            ? await workflow.preview.getPreviewLogsContext(auth.orgId, taskId)
            : await workflow.preview.getProjectPreviewLogsContext(auth.orgId, projectId!, branchName);
        if (!ctx.preview) {
          throw new HttpError(404, "No preview found");
        }
        assertProjectAccess(auth, ctx.preview.projectId);

        const buffered = workflow.preview.getBufferedServiceLogs(ctx.preview.id);
        const combined = buffered.map((entry) => ({
          service: redactSecrets(entry.service, ctx.secretValues),
          stream: entry.stream,
          line: redactSecrets(entry.line, ctx.secretValues),
          at: entry.at,
        }));

        const isTerminal = ctx.preview.status === "STOPPED" || ctx.preview.status === "FAILED";
        const snapshotServices = buffered.length === 0 ? ctx.services : [];
        const snapshotSidecars = isTerminal || buffered.length === 0 ? ctx.sidecars : [];

        if (
          ctx.preview.executionRef &&
          deps.executionPlane.readPreviewLogsSnapshot &&
          (snapshotServices.length > 0 || snapshotSidecars.length > 0)
        ) {
          const snapshot = await deps.executionPlane
            .readPreviewLogsSnapshot({
              runId: ctx.preview.id,
              executionRef: ctx.preview.executionRef,
              services: snapshotServices,
              sidecars: snapshotSidecars,
            })
            .catch(() => []);
          for (const entry of snapshot) {
            combined.push({
              service: redactSecrets(entry.service, ctx.secretValues),
              stream: entry.stream,
              line: redactSecrets(entry.line, ctx.secretValues),
              at: entry.at,
            });
          }
        }

        const serviceFilter = service?.toLowerCase();
        const filtered = serviceFilter
          ? combined.filter((entry) => entry.service.toLowerCase() === serviceFilter)
          : combined;

        const maxLines = lines ?? 100;
        const sliced = filtered.slice(-maxLines);

        return {
          previewId: ctx.preview.id,
          status: ctx.preview.status,
          availableServices: [...new Set([...ctx.services, ...ctx.sidecars])],
          totalReturned: sliced.length,
          lines: sliced,
        };
      }),
  );

  // ---- Standalone Ephemeral E2E Tools --------------------------------------
  server.registerTool(
    "run_ephemeral_e2e",
    {
      title: "Run Ephemeral E2E",
      description:
        "Launch an isolated on-demand full-stack + sidecar E2E environment for a ProjectConfigV3 verify suite without creating a coding task (non-blocking; returns immediately while the sandbox runs and tears down cleanly when finished).",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        ref: z.string().trim().min(1).max(255).optional().describe("Git branch or tag to test (defaults to project defaultBranch)."),
        commitSha: z.string().trim().regex(/^[0-9a-f]{40}$/i).optional().describe("Optional 40-char commit SHA to check out."),
        pullRequestNumber: z.number().int().positive().optional().describe("Optional GitHub PR number to test and/or comment on."),
        componentId: SlugSchema.optional().describe("Optional single verifiable component ID (runs all verifiable components sequentially if omitted)."),
        componentIds: z.array(SlugSchema).min(1).max(20).optional().describe("Optional list of verifiable component IDs."),
        grep: z.string().trim().min(1).max(200).optional().describe("Optional Playwright --grep filter."),
        specPaths: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe("Optional repo-relative spec paths to run."),
        capture: z
          .object({
            video: VerifyCaptureModeSchema.optional().describe("Video capture mode: off, retain-on-failure, or on."),
            trace: VerifyCaptureModeSchema.optional().describe("Playwright trace capture mode: off, retain-on-failure, or on."),
            htmlReport: z.boolean().optional().describe("Generate and persist Playwright HTML report (default true)."),
          })
          .optional()
          .describe("Capture settings for video, trace, and HTML report."),
        postPrComment: z.boolean().optional().describe("Post/update a PR comment with E2E summary and artifact links (requires pullRequestNumber)."),
        timeoutSec: z.number().int().min(60).max(7200).optional().describe("Execution timeout in seconds (60..7200, default 1800)."),
      },
    },
    async (args) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, args.projectId, tx));
        assertProjectAccess(auth, project.id);
        const parsed = StartE2eRunSchema.parse({
          ref: args.ref,
          commitSha: args.commitSha,
          pullRequestNumber: args.pullRequestNumber,
          componentId: args.componentId,
          componentIds: args.componentIds,
          grep: args.grep,
          specPaths: args.specPaths,
          capture: args.capture,
          postPrComment: args.postPrComment,
          timeoutSec: args.timeoutSec,
        });
        const run = await workflow.e2e.startRun(auth.orgId, project.id, parsed, "mcp");
        return {
          run,
          uiUrl: run.uiUrl,
          note: "Ephemeral E2E environment is booting asynchronously. Poll get_ephemeral_e2e_status or call tail_ephemeral_e2e_logs to follow progress.",
        };
      }),
  );

  server.registerTool(
    "get_ephemeral_e2e_status",
    {
      title: "Get Ephemeral E2E Status",
      description:
        "Inspect a standalone ephemeral E2E run's status, test counts, command results, HTML report URL, and captured video/trace/log artifacts.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
      },
    },
    async ({ e2eRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const run: E2eRunDetailDto = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, run.projectId);
        const base = normalizeBaseUrl(controlPlaneUrl);
        const artifacts = run.artifacts.map((a) => ({
          ...a,
          contentUrl: `${base}/api/e2e-runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(a.id)}/content`,
        }));
        const nextActionHint =
          run.status === "QUEUED" || run.status === "RUNNING"
            ? "Run is still executing. Poll get_ephemeral_e2e_status or call tail_ephemeral_e2e_logs, or cancel_ephemeral_e2e to abort."
            : run.status === "COMPLETED"
              ? `E2E suite PASSED.${run.reportUrl ? ` HTML report: ${run.reportUrl}` : ""}`
              : `E2E run finished with status ${run.status}${run.error ? `: ${run.error}` : ""}.`;
        return {
          run: { ...run, artifacts },
          nextActionHint,
        };
      }),
  );

  server.registerTool(
    "tail_ephemeral_e2e_logs",
    {
      title: "Tail Ephemeral E2E Logs",
      description: "Return redacted trailing log lines from a live or completed standalone ephemeral E2E run.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
        lines: z.number().int().min(1).max(1000).optional().describe("Number of trailing lines to return (default 100, max 1000)."),
      },
    },
    async ({ e2eRunId, lines }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const run = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, run.projectId);
        const snapshot = await workflow.e2e.getLogsSnapshot(auth.orgId, run.id, lines ?? 100);
        return {
          e2eRunId: run.id,
          status: snapshot.status,
          totalReturned: snapshot.lines.length,
          lines: snapshot.lines,
        };
      }),
  );

  server.registerTool(
    "cancel_ephemeral_e2e",
    {
      title: "Cancel Ephemeral E2E",
      description: "Cancel a running standalone ephemeral E2E run and tear down its sandbox and sidecars.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
      },
    },
    async ({ e2eRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, existing.projectId);
        const run = await workflow.e2e.cancelRun(auth.orgId, existing.id, "Cancelled via MCP");
        return { run };
      }),
  );

  return server;
}

export function createInboundMcpRouter(opts: InboundMcpOptions): Hono {
  const r = new Hono();

  r.all("*", async (c) => {
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const auth = rawToken ? await opts.tokenStore.authenticate(rawToken) : null;
    if (!auth) {
      const resourceMetadataUrl = `${normalizeBaseUrl(opts.controlPlaneUrl)}/.well-known/oauth-protected-resource`;
      c.header(
        "WWW-Authenticate",
        `Bearer realm="sdlc-ai-mcp", resource_metadata="${resourceMetadataUrl}"`,
      );
      return c.json({ error: "Invalid or missing MCP Bearer token" }, 401);
    }

    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.json({ error: "Method Not Allowed. Use POST for stateless MCP Streamable HTTP." }, 405);
    }

    const server = createConfiguredMcpServer(auth, opts);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  return r;
}

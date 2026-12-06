import { eq } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { ZodError, z } from "zod";
import {
  CreateTaskSchema,
  ExtendPreviewSchema,
  MAX_PREVIEW_TTL_MINUTES,
  MIN_PREVIEW_TTL_MINUTES,
  MaxConcurrentTasksSchema,
  ProjectConfigV3Schema,
  ProjectSlugSchema,
  RepositorySchema,
  SlugSchema,
  StartE2eRunSchema,
  TaskStageKindSchema,
  VerifyCaptureModeSchema,
  redactSecrets,
  type E2eRunDetailDto,
  type ProjectConfigV3,
  type ProjectConfigV3Input,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { organizations } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { Deps } from "../pipeline/deps.js";
import { createProjectRecord } from "../pipeline/projects-service.js";
import { listProjectSecretsMeta, listProjects, requireProject, requireTask } from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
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

const PROJECT_CONFIG_GUIDE = {
  schemaVersion: 3,
  description:
    "ProjectConfigV3 defines how SDLC-AI prepares workspaces, runs agents, verifies components, executes stage pipelines, deploys, and runs ephemeral feature previews.",
  notes:
    "Never pass secrets (LLM keys, MCP tokens, deploy credentials) in ProjectConfigV3 or MCP tool calls. Reference secrets as ${{ secrets.SECRET_NAME }} and ask a human to add them in Project Settings.",
  fieldGuide: {
    version: "Must be literal 3.",
    vcs: "{ provider: 'github', createIssueOnTask?: boolean, branchTemplate?: string (must contain '{{id}}') }",
    runtime:
      "{ image?, toolchains?: Record<string, string>, requireBins?: string[], resources?: { cpu: 1..16, memoryMb: 512..65536 }, env?: Record<string, string>, globalSetup?: CommandSpec[], sidecars?: Sidecar[] }",
    agent:
      "{ harness: 'opencode', models?: { developer, fast }, providers?: Record<string, { baseUrl?, apiKeySecret? }>, mcpServers?: McpServerConfig[], timeoutMin?: { planning, development, review, testWriter } }",
    components:
      "Non-empty array of { id, name, path? ('.' or subdir), dependsOn?: string[], setup?: CommandSpec[], checks?: CommandSpec[], verify?: { command, timeoutMin?, playwrightReportDir?, coverage? }, scopePaths?: string[], envFiles?: Array<{ path, content }> }",
    reviewers: "Array of { id, name, focus?, checklist: string[] }",
    pipeline:
      "Ordered stage array; kinds: PLANNING, DEVELOPMENT, VERIFY_COMPONENT, COMMAND_GATE, GITHUB_CHECKS, AGENT_REVIEW, HUMAN_REVIEW, DEPLOY",
    deployTargets: "Optional array of { id, componentId, provider, pathPrefix?, url? }",
    preview:
      "Optional { enabled: boolean, ttlMinutes?: 10..240, expose: { componentId, port, path?, rewriteHost? }, services: PreviewServiceConfig[] }",
  },
  starterExample: STARTER_PROJECT_CONFIG_V3,
};

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function projectSettingsUrl(controlPlaneUrl: string, slug: string): string {
  return `${normalizeBaseUrl(controlPlaneUrl)}/projects/${encodeURIComponent(slug)}/settings`;
}

function taskUiUrl(controlPlaneUrl: string, taskId: string): string {
  return `${normalizeBaseUrl(controlPlaneUrl)}/tasks/${encodeURIComponent(taskId)}`;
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

function buildNextActionHint(detail: TaskDetail, taskUrl: string): string {
  const pendingQuestion = detail.questions.find((q) => q.status === "PENDING");
  if (pendingQuestion) {
    return `Task is WAITING on a Planner clarifying question. Call steer_task with taskId="${detail.id}" and your answer.`;
  }
  if (detail.status === "FAILED") {
    return `Task FAILED${detail.error ? `: ${detail.error}` : ""}. Call retry_task to re-run the failed stage.`;
  }
  if (detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING") {
    return `Task is awaiting human approval at ${taskUrl} (approvals cannot be submitted over MCP).`;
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
      capabilities: {
        tools: {},
        resources: {},
      },
    },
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
        const runtime = await deps.registry.forProject(auth.orgId, projectId);
        assertProjectAccess(auth, runtime.project.id);
        const [secretsMeta, activeTasks, mainPreview] = await Promise.all([
          deps.dbScope.forOrg(auth.orgId).query((tx) => listProjectSecretsMeta(auth.orgId, runtime.project.id, tx)),
          workflow.activeTasks(auth.orgId, runtime.project.id),
          workflow.preview.getProjectMainPreview(auth.orgId, runtime.project.id),
        ]);
        return {
          project: {
            id: runtime.project.id,
            orgId: runtime.project.orgId,
            slug: runtime.project.slug,
            name: runtime.project.name,
            owner: runtime.project.owner,
            repo: runtime.project.repo,
            defaultBranch: runtime.project.defaultBranch,
            configHash: runtime.project.configHash,
            maxConcurrentTasks: runtime.project.maxConcurrentTasks,
            archivedAt: runtime.project.archivedAt ? runtime.project.archivedAt.toISOString() : null,
            config: runtime.config,
          },
          secrets: secretsMeta,
          activeTasks: activeTasks.map((t) => ({
            id: t.id,
            title: t.title,
            stageId: t.stageId,
            stageKind: TaskStageKindSchema.parse(t.stageKind),
            status: t.status,
          })),
          mainPreview,
          settingsUrl: projectSettingsUrl(controlPlaneUrl, runtime.project.slug),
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
        "Register a GitHub repository as an SDLC-AI project using ProjectConfigV3 (or a starter default). Requires an unrestricted admin token. Never accepts secrets — returns settingsUrl so a human can attach a GitHub App installation and configure provider keys safely.",
      inputSchema: {
        owner: z.string().trim().min(1).describe("GitHub repository owner or org."),
        repo: z.string().trim().min(1).describe("GitHub repository name."),
        defaultBranch: z.string().trim().min(1).optional().describe("Default branch (default 'main')."),
        name: z.string().trim().min(1).max(120).optional().describe("Human-readable project name."),
        slug: ProjectSlugSchema.optional().describe("Optional URL-safe slug (defaults to slugified repo name)."),
        config: z
          .record(z.unknown())
          .optional()
          .describe("Optional ProjectConfigV3 object. Uses a starter config if omitted."),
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
        const settingsUrl = projectSettingsUrl(controlPlaneUrl, created.slug);
        return {
          project: {
            id: created.id,
            slug: created.slug,
            name: created.name,
            owner: created.owner,
            repo: created.repo,
            defaultBranch: created.defaultBranch,
            configHash: created.configHash,
            maxConcurrentTasks: created.maxConcurrentTasks,
          },
          settingsUrl,
          nextStep: `Open ${settingsUrl} in the SDLC-AI UI to connect a GitHub App installation (and configure any LLM/MCP secrets) before starting tasks.`,
        };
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
        const pendingQuestion = detail.questions.find((q) => q.status === "PENDING") ?? null;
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
          latestTestRuns,
          activeRuns,
          preview,
          taskUrl: url,
          nextActionHint: buildNextActionHint(detail, url),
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

  // ---- Preview Tools -------------------------------------------------------
  server.registerTool(
    "start_preview",
    {
      title: "Start Preview",
      description:
        "Launch an ephemeral full-stack preview for a task's feature branch (non-blocking; returns immediately while the sandbox boots).",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        ttlMinutes: z
          .number()
          .int()
          .min(MIN_PREVIEW_TTL_MINUTES)
          .max(MAX_PREVIEW_TTL_MINUTES)
          .optional()
          .describe("Preview lifetime in minutes (10..240)."),
      },
    },
    async ({ taskId, ttlMinutes }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const preview = await workflow.preview.startPreview(auth.orgId, existing.id, { ttlMinutes });
        return {
          preview,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
          note: "Preview is booting asynchronously. Call get_preview or tail_preview_logs to check readiness and obtain a signed openUrl.",
        };
      }),
  );

  server.registerTool(
    "get_preview",
    {
      title: "Get Preview",
      description:
        "Get the latest preview status for a task along with a short-lived signed openUrl when the preview is active.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const preview = await workflow.preview.getLatestForTask(auth.orgId, existing.id);
        let openUrl: string | null = null;
        let openUrlExpiresAt: string | null = null;
        let mainOpenUrl: string | null = null;

        if (preview && (preview.status === "STARTING" || preview.status === "RUNNING")) {
          const taskSession = await workflow.preview.createOpenSession(auth.orgId, existing.id, "task").catch(() => null);
          if (taskSession) {
            openUrl = taskSession.url;
            openUrlExpiresAt = taskSession.expiresAt;
          }
          if (preview.isMain) {
            const mainSession = await workflow.preview.createOpenSession(auth.orgId, existing.id, "main").catch(() => null);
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
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "stop_preview",
    {
      title: "Stop Preview",
      description: "Stop an active preview for a task.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const preview = await workflow.preview.stopPreview(auth.orgId, existing.id);
        return {
          preview,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "extend_preview",
    {
      title: "Extend Preview",
      description: "Extend the TTL of an active preview.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        minutes: z.number().int().min(5).max(120).optional().describe("Minutes to extend by (5..120, default 30)."),
      },
    },
    async ({ taskId, minutes }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const parsed = ExtendPreviewSchema.parse({ minutes });
        const preview = await workflow.preview.extendPreview(auth.orgId, existing.id, parsed.minutes);
        return {
          preview,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "promote_preview",
    {
      title: "Promote Preview",
      description: "Promote an active task preview to the project's stable Main Preview URL.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
      },
    },
    async ({ taskId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const preview = await workflow.preview.promotePreview(auth.orgId, existing.id);
        const mainSession = await workflow.preview.createOpenSession(auth.orgId, existing.id, "main").catch(() => null);
        return {
          preview,
          mainOpenUrl: mainSession?.url ?? null,
          mainOpenUrlExpiresAt: mainSession?.expiresAt ?? null,
          taskUrl: taskUiUrl(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "tail_preview_logs",
    {
      title: "Tail Preview Logs",
      description:
        "Return a redacted snapshot of the latest service and sidecar log lines from a task's preview (combining in-memory buffer and CloudWatch backfill).",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        lines: z.number().int().min(1).max(500).optional().describe("Number of trailing lines to return (default 100, max 500)."),
        service: z.string().trim().min(1).optional().describe("Optional service or sidecar name filter."),
      },
    },
    async ({ taskId, lines, service }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const ctx = await workflow.preview.getPreviewLogsContext(auth.orgId, taskId);
        if (!ctx.preview) {
          throw new HttpError(404, "No preview found for this task");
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
      c.header("WWW-Authenticate", 'Bearer realm="sdlc-ai-mcp"');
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

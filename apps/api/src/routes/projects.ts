import { Hono } from "hono";
import {
  CreateProjectSchema,
  GitHubWorkflowsResponseSchema,
  McpServerTestResultSchema,
  ProjectConfigV3Schema,
  TaskStageKindSchema,
  TestConnectionSchema,
  UpdateProjectSchema,
  UpdateProjectSettingsSchema,
  UpsertSecretSchema,
  type ProjectDetail,
  type ProjectSettings,
  type ProjectSummary,
  type SandboxImageStatus,
} from "@sdlc-ai/shared";
import { env } from "../env.js";
import { errorMessage, HttpError } from "../errors.js";
import { probeMcpServer, resolveConfiguredMcpServer } from "./mcp-proxy.js";
import type { Deps } from "../pipeline/deps.js";
import {
  archiveProjectRecord,
  createProjectRecord,
  deleteProjectRecord,
  deleteProjectSecretRecord,
  restoreProjectRecord,
  updateProjectRecord,
  updateProjectSettingsRecord,
  upsertProjectSecretRecord,
} from "../pipeline/projects-service.js";
import { listProjectSecretsMeta, listProjects, requireProject } from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { parseBody } from "./app.js";

export function projectsRoutes(deps: Deps, workflow: WorkflowService) {
  const r = new Hono();

  r.get("/", async (c) => {
    const [allProjects, activeAll] = await Promise.all([
      listProjects(deps.db),
      workflow.activeTasks(),
    ]);
    const counts = new Map<string, number>();
    for (const t of activeAll) {
      counts.set(t.projectId, (counts.get(t.projectId) ?? 0) + 1);
    }
    const summaries: ProjectSummary[] = allProjects.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      owner: p.owner,
      repo: p.repo,
      defaultBranch: p.defaultBranch,
      archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
      activeTaskCount: counts.get(p.id) ?? 0,
      maxConcurrentTasks: p.maxConcurrentTasks,
      configHash: p.configHash,
    }));
    return c.json(summaries);
  });

  // TODO: Add an Onboarding Agent endpoint later to inspect a repo and generate ProjectConfigV3 automatically.

  r.post("/test-connection", async (c) => {
    const input = await parseBody(c.req.raw, TestConnectionSchema);
    return c.json(await deps.registry.testGitHubConnection(input));
  });

  r.post("/", async (c) => {
    const input = await parseBody(c.req.raw, CreateProjectSchema);
    const created = await createProjectRecord(deps, input);
    return c.json(await readSettings(deps, workflow, created.id), 201);
  });

  r.get("/:projectId", async (c) => {
    return c.json(await readSettings(deps, workflow, c.req.param("projectId")));
  });

  r.patch("/:projectId", async (c) => {
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSchema);
    const updated = await updateProjectRecord(deps, projectId, input);
    return c.json(await readSettings(deps, workflow, updated.id));
  });

  r.put("/:projectId", async (c) => {
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSchema);
    const updated = await updateProjectRecord(deps, projectId, input);
    return c.json(await readSettings(deps, workflow, updated.id));
  });

  r.patch("/:projectId/settings", async (c) => {
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSettingsSchema);
    const updated = await updateProjectSettingsRecord(deps, projectId, input);
    return c.json(await readSettings(deps, workflow, updated.id));
  });

  r.post("/:projectId/archive", async (c) => {
    const archived = await archiveProjectRecord(deps, c.req.param("projectId"));
    return c.json(await readSettings(deps, workflow, archived.id));
  });

  r.post("/:projectId/restore", async (c) => {
    const restored = await restoreProjectRecord(deps, c.req.param("projectId"));
    return c.json(await readSettings(deps, workflow, restored.id));
  });

  r.delete("/:projectId", async (c) => {
    return c.json(await deleteProjectRecord(deps, workflow, c.req.param("projectId")));
  });

  r.put("/:projectId/secrets/:name", async (c) => {
    const input = await parseBody(c.req.raw, UpsertSecretSchema);
    const meta = await upsertProjectSecretRecord(
      deps,
      c.req.param("projectId"),
      c.req.param("name"),
      input.value,
    );
    return c.json(meta);
  });

  r.delete("/:projectId/secrets/:name", async (c) => {
    await deleteProjectSecretRecord(deps, c.req.param("projectId"), c.req.param("name"));
    return c.json({ ok: true });
  });

  r.get("/:projectId/config", async (c) => {
    const project = await requireProject(c.req.param("projectId"), deps.db);
    return c.json({
      config: ProjectConfigV3Schema.parse(project.config),
      configHash: project.configHash,
      updatedAt: project.updatedAt.toISOString(),
    });
  });

  r.get("/:projectId/preview/main", async (c) => {
    return c.json(await workflow.preview.getProjectMainPreview(c.req.param("projectId")));
  });

  r.post("/:projectId/preview/main/session", async (c) => {
    return c.json(await workflow.preview.createProjectMainOpenSession(c.req.param("projectId")));
  });

  r.post("/:projectId/preview/main/demote", async (c) => {
    return c.json(await workflow.preview.demoteProjectMainPreview(c.req.param("projectId")));
  });

  r.get("/:projectId/image-status", async (c) => {
    await deps.registry.forProject(c.req.param("projectId"));
    return c.json(await readSandboxImageStatus(deps));
  });

  r.get("/:projectId/github-workflows", async (c) => {
    const runtime = await deps.registry.forProject(c.req.param("projectId"));
    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      return c.json(
        GitHubWorkflowsResponseSchema.parse({
          workflows: [],
          error: "GITHUB_TOKEN is not configured",
        }),
      );
    }
    try {
      const workflows = await runtime.vcs.listWorkflows(
        {
          owner: runtime.project.owner,
          repo: runtime.project.repo,
          ref: runtime.project.defaultBranch,
        },
        token,
      );
      return c.json(GitHubWorkflowsResponseSchema.parse({ workflows, error: null }));
    } catch (err) {
      return c.json(
        GitHubWorkflowsResponseSchema.parse({
          workflows: [],
          error: errorMessage(err),
        }),
      );
    }
  });

  r.post("/:projectId/mcp-servers/:serverId/test", async (c) => {
    const projectId = c.req.param("projectId");
    const serverId = c.req.param("serverId");
    const runtime = await deps.registry.forProject(projectId);
    const cfgServer = runtime.config.agent.mcpServers.find((s) => s.id === serverId);
    if (!cfgServer) {
      throw new HttpError(404, `MCP server "${serverId}" not found in project configuration`);
    }

    if (cfgServer.type !== "remote") {
      return c.json(
        McpServerTestResultSchema.parse({
          ok: false,
          error:
            'Connection test is only supported for "remote" MCP servers; "local" stdio MCP servers run inside worker sandboxes.',
        }),
      );
    }

    if (env.SDLC_FAKES) {
      return c.json(
        McpServerTestResultSchema.parse({
          ok: true,
          serverName: cfgServer.name ?? cfgServer.id,
          protocolVersion: "2025-03-26",
          toolCount: 2,
          toolNames: ["fake_get_issue", "fake_get_design"],
          latencyMs: 5,
          error: null,
        }),
      );
    }

    try {
      const resolved = resolveConfiguredMcpServer(serverId, runtime.config, runtime.secrets);
      if (!resolved) {
        return c.json(
          McpServerTestResultSchema.parse({
            ok: false,
            error: `MCP server "${serverId}" could not be resolved`,
          }),
        );
      }
      return c.json(McpServerTestResultSchema.parse(await probeMcpServer(resolved)));
    } catch (err) {
      return c.json(
        McpServerTestResultSchema.parse({
          ok: false,
          error: errorMessage(err),
        }),
      );
    }
  });

  return r;
}

async function readSettings(
  deps: Deps,
  workflow: WorkflowService,
  projectIdOrSlug: string,
): Promise<ProjectSettings> {
  const runtime = await deps.registry.forProject(projectIdOrSlug);
  const { project, config } = runtime;
  const [github, secretsMeta, projectActive, globalActive, sandboxImageStatus, mainPreview] = await Promise.all([
    runtime.vcs.testConnection(
      { owner: project.owner, repo: project.repo },
      runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : ""),
    ),
    listProjectSecretsMeta(project.id, deps.db),
    workflow.activeTasks(project.id),
    workflow.activeTasks(),
    readSandboxImageStatus(deps),
    workflow.preview.getProjectMainPreview(project.id),
  ]);

  const activeTasks = projectActive.map((t) => ({
    id: t.id,
    title: t.title,
    stageId: t.stageId,
    stageKind: TaskStageKindSchema.parse(t.stageKind),
  }));

  const detail: ProjectDetail = {
    id: project.id,
    slug: project.slug,
    name: project.name,
    owner: project.owner,
    repo: project.repo,
    defaultBranch: project.defaultBranch,
    config,
    configHash: project.configHash,
    maxConcurrentTasks: project.maxConcurrentTasks,
    archivedAt: project.archivedAt ? project.archivedAt.toISOString() : null,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };

  return {
    project: detail,
    github,
    secrets: secretsMeta,
    sandboxImageStatus,
    fakes: env.SDLC_FAKES,
    activeTasks,
    activeTaskCount: activeTasks.length,
    maxConcurrentTasks: project.maxConcurrentTasks,
    globalActiveTaskCount: globalActive.length,
    maxGlobalConcurrentTasks: env.MAX_GLOBAL_CONCURRENT_TASKS,
    mainPreview,
  };
}

async function readSandboxImageStatus(deps: Deps): Promise<SandboxImageStatus> {
  return deps.executionPlane.checkRuntimeHealth();
}

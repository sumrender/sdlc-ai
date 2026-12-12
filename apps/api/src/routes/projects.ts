import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  CreatePreviewSessionSchema,
  CreateProjectSchema,
  ExtendPreviewSchema,
  GitHubInstallationDtoSchema,
  GitHubWorkflowsResponseSchema,
  McpServerTestResultSchema,
  ProjectConfigV3Schema,
  StartE2eRunSchema,
  StartProjectPreviewSchema,
  StopProjectPreviewSchema,
  TaskStageKindSchema,
  TestConnectionSchema,
  UpdateProjectSchema,
  UpdateProjectSettingsSchema,
  UpsertSecretSchema,
  type E2eTriggerSource,
  type McpTokenRole,
  type ProjectDetail,
  type ProjectSettings,
  type ProjectRepoSummary,
  type ProjectSummary,
  type SandboxImageStatus,
} from "@sdlc-ai/shared";
import {
  assertApiAccess,
  assertOrgWideToken,
  getApiAuth,
  getAuth,
  hasOrgRole,
  isProjectScopedToken,
  tokenProjectScope,
  type AuthContext,
} from "../auth/middleware.js";
import type { ProjectRepoRecord } from "../db/repos.js";
import { organizations } from "../db/schema.js";
import { env } from "../env.js";
import { errorMessage, HttpError } from "../errors.js";
import { probeMcpServer, resolveConfiguredMcpServer } from "./mcp-proxy.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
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
import {
  listOrgSecretsMeta,
  listProjectSecretsMeta,
  listProjects,
  requireProject,
} from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { parseBody } from "./body.js";
import { streamPreviewLogsResponse } from "./preview-logs.js";

export function projectsRoutes(deps: Deps, workflow: WorkflowService) {
  const r = new Hono();

  /**
   * Auth for `/:projectId/...` routes. Browser sessions pass through; API tokens must hold
   * `tokenRole`, and project-scoped tokens must cover the addressed project.
   */
  async function authorizeProject(c: Context, tokenRole: McpTokenRole): Promise<AuthContext> {
    const auth = getApiAuth(c, tokenRole);
    if (isProjectScopedToken(auth)) {
      const project = await deps.dbScope
        .forOrg(auth.orgId)
        .query((tx) => requireProject(auth.orgId, c.req.param("projectId") ?? "", tx));
      assertApiAccess(auth, tokenRole, project.id);
    }
    return auth;
  }

  r.get("/", async (c) => {
    const auth = getApiAuth(c, "read");
    const scope = tokenProjectScope(auth);
    const [orgProjects, activeAll] = await Promise.all([
      deps.dbScope.forOrg(auth.orgId).query((tx) => listProjects(auth.orgId, tx)),
      workflow.activeTasks(auth.orgId),
    ]);
    const allProjects = scope ? orgProjects.filter((p) => scope.includes(p.id)) : orgProjects;
    const counts = new Map<string, number>();
    for (const t of activeAll) {
      counts.set(t.projectId, (counts.get(t.projectId) ?? 0) + 1);
    }
    const summaries: ProjectSummary[] = allProjects.map((p) => ({
      id: p.id,
      orgId: p.orgId,
      slug: p.slug,
      previewSlug: p.previewSlug,
      name: p.name,
      owner: p.owner,
      repo: p.repo,
      defaultBranch: p.defaultBranch,
      githubInstallationId: p.githubInstallationId,
      archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
      activeTaskCount: counts.get(p.id) ?? 0,
      maxConcurrentTasks: p.maxConcurrentTasks,
      configHash: p.configHash,
    }));
    return c.json(summaries);
  });

  // TODO: Add an Onboarding Agent endpoint later to inspect a repo and generate ProjectConfigV3 automatically.

  r.post("/test-connection", async (c) => {
    const auth = getApiAuth(c, "admin");
    assertOrgWideToken(auth);
    const input = await parseBody(c.req.raw, TestConnectionSchema);
    return c.json(await deps.registry.testGitHubConnection(auth.orgId, input));
  });

  r.post("/", async (c) => {
    // Mirrors MCP `register_project`: tokens must be unrestricted admin and can never carry secrets.
    const auth = getApiAuth(c, "admin");
    assertOrgWideToken(auth);
    const input = await parseBody(c.req.raw, CreateProjectSchema);
    assertSecretWriteAllowed(auth, input.secrets, false);
    const created = await createProjectRecord(deps, auth.orgId, auth.org.slug, input);
    return c.json(await readSettings(deps, workflow, auth.orgId, created.id), 201);
  });

  r.get("/:projectId", async (c) => {
    const auth = await authorizeProject(c, "read");
    return c.json(await readSettings(deps, workflow, auth.orgId, c.req.param("projectId")));
  });

  r.patch("/:projectId", async (c) => {
    const auth = await authorizeProject(c, "admin");
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSchema);
    assertSecretWriteAllowed(auth, input.secrets, true);
    const updated = await updateProjectRecord(deps, auth.orgId, projectId, input);
    return c.json(await readSettings(deps, workflow, auth.orgId, updated.id));
  });

  r.put("/:projectId", async (c) => {
    const auth = await authorizeProject(c, "admin");
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSchema);
    assertSecretWriteAllowed(auth, input.secrets, true);
    const updated = await updateProjectRecord(deps, auth.orgId, projectId, input);
    return c.json(await readSettings(deps, workflow, auth.orgId, updated.id));
  });

  r.patch("/:projectId/settings", async (c) => {
    const auth = await authorizeProject(c, "admin");
    const projectId = c.req.param("projectId");
    const input = await parseBody(c.req.raw, UpdateProjectSettingsSchema);
    const updated = await updateProjectSettingsRecord(deps, auth.orgId, projectId, input);
    return c.json(await readSettings(deps, workflow, auth.orgId, updated.id));
  });

  r.post("/:projectId/archive", async (c) => {
    const auth = await authorizeProject(c, "admin");
    const archived = await archiveProjectRecord(deps, auth.orgId, c.req.param("projectId"));
    return c.json(await readSettings(deps, workflow, auth.orgId, archived.id));
  });

  r.post("/:projectId/restore", async (c) => {
    const auth = await authorizeProject(c, "admin");
    const restored = await restoreProjectRecord(deps, auth.orgId, c.req.param("projectId"));
    return c.json(await readSettings(deps, workflow, auth.orgId, restored.id));
  });

  r.delete("/:projectId", async (c) => {
    const auth = await authorizeProject(c, "admin");
    requireOrgAdmin(auth, "Deleting a project");
    return c.json(await deleteProjectRecord(deps, workflow, auth.orgId, c.req.param("projectId")));
  });

  // Secret mutations are browser-only (getAuth rejects API tokens) and require org admin (ADR 0008).
  r.put("/:projectId/secrets/:name", async (c) => {
    const auth = getAuth(c);
    requireOrgAdmin(auth, "Managing project secrets");
    const input = await parseBody(c.req.raw, UpsertSecretSchema);
    const meta = await upsertProjectSecretRecord(
      deps,
      auth.orgId,
      c.req.param("projectId"),
      c.req.param("name"),
      input.value,
    );
    return c.json(meta);
  });

  r.delete("/:projectId/secrets/:name", async (c) => {
    const auth = getAuth(c);
    requireOrgAdmin(auth, "Managing project secrets");
    await deleteProjectSecretRecord(deps, auth.orgId, c.req.param("projectId"), c.req.param("name"));
    return c.json({ ok: true });
  });

  r.get("/:projectId/config", async (c) => {
    const auth = await authorizeProject(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    return c.json({
      config: ProjectConfigV3Schema.parse(project.config),
      configHash: project.configHash,
      updatedAt: project.updatedAt.toISOString(),
    });
  });

  r.get("/:projectId/preview", async (c) => {
    const auth = getApiAuth(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "read", project.id);
    const branchName = c.req.query("branchName")?.trim() || undefined;
    return c.json(await workflow.preview.getLatestStandaloneForProject(auth.orgId, project.id, branchName));
  });

  r.get("/:projectId/previews", async (c) => {
    const auth = getApiAuth(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "read", project.id);
    const rawLimit = Number(c.req.query("limit") ?? "20");
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    return c.json(await workflow.preview.listStandaloneForProject(auth.orgId, project.id, limit));
  });

  r.post("/:projectId/preview/start", async (c) => {
    const auth = getApiAuth(c, "write");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "write", project.id);
    const input = await parseBody(c.req.raw, StartProjectPreviewSchema);
    return c.json(await workflow.preview.startProjectPreview(auth.orgId, project.id, input), 201);
  });

  r.post("/:projectId/preview/stop", async (c) => {
    const auth = getApiAuth(c, "write");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "write", project.id);
    const input = await parseBody(c.req.raw, StopProjectPreviewSchema);
    return c.json(await workflow.preview.stopStandalonePreviewForProject(auth.orgId, project.id, input.branchName));
  });

  r.post("/:projectId/preview/extend", async (c) => {
    const auth = getApiAuth(c, "write");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "write", project.id);
    const input = await parseBody(c.req.raw, ExtendPreviewSchema);
    const branchName = c.req.query("branchName")?.trim() || undefined;
    return c.json(
      await workflow.preview.extendStandalonePreviewForProject(auth.orgId, project.id, input.minutes, branchName),
    );
  });

  r.post("/:projectId/preview/session", async (c) => {
    const auth = getApiAuth(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "read", project.id);
    const input = await parseBody(c.req.raw, CreatePreviewSessionSchema);
    const branchName = c.req.query("branchName")?.trim() || undefined;
    return c.json(
      await workflow.preview.createStandaloneOpenSessionForProject(auth.orgId, project.id, input.target, branchName),
    );
  });

  r.post("/:projectId/preview/promote", async (c) => {
    const auth = getApiAuth(c, "write");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "write", project.id);
    const branchName = c.req.query("branchName")?.trim() || undefined;
    return c.json(await workflow.preview.promoteStandalonePreviewForProject(auth.orgId, project.id, branchName));
  });

  r.get("/:projectId/preview/logs", async (c) => {
    const auth = getApiAuth(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "read", project.id);
    const branchName = c.req.query("branchName")?.trim() || undefined;
    const { preview, services, sidecars, secretValues } = await workflow.preview.getProjectPreviewLogsContext(
      auth.orgId,
      project.id,
      branchName,
    );
    if (!preview) {
      throw new HttpError(404, "No preview found for this project");
    }
    return streamPreviewLogsResponse(c, deps, workflow, {
      preview,
      services,
      sidecars,
      secretValues,
    });
  });

  r.get("/:projectId/preview/main", async (c) => {
    const auth = await authorizeProject(c, "read");
    return c.json(await workflow.preview.getProjectMainPreview(auth.orgId, c.req.param("projectId")));
  });

  r.post("/:projectId/preview/main/session", async (c) => {
    const auth = await authorizeProject(c, "read");
    return c.json(await workflow.preview.createProjectMainOpenSession(auth.orgId, c.req.param("projectId")));
  });

  r.post("/:projectId/preview/main/demote", async (c) => {
    const auth = await authorizeProject(c, "write");
    return c.json(await workflow.preview.demoteProjectMainPreview(auth.orgId, c.req.param("projectId")));
  });

  r.get("/:projectId/image-status", async (c) => {
    const auth = await authorizeProject(c, "read");
    await deps.registry.forProject(auth.orgId, c.req.param("projectId"));
    return c.json(await readSandboxImageStatus(deps));
  });

  r.get("/:projectId/github-workflows", async (c) => {
    const auth = await authorizeProject(c, "read");
    const runtime = await deps.registry.forProject(auth.orgId, c.req.param("projectId"));
    const token = await runtime.resolveVcsToken();
    if (!token) {
      return c.json(
        GitHubWorkflowsResponseSchema.parse({
          workflows: [],
          error: "GitHub App installation is not connected for this project",
        }),
      );
    }
    try {
      const workflows = await runtime.vcs.listWorkflows(
        {
          owner: runtime.primaryRepo.owner,
          repo: runtime.primaryRepo.repo,
          ref: runtime.primaryRepo.defaultBranch,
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
    const auth = await authorizeProject(c, "admin");
    const projectId = c.req.param("projectId");
    const serverId = c.req.param("serverId");
    const runtime = await deps.registry.forProject(auth.orgId, projectId);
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

  r.get("/:projectId/e2e-runs", async (c) => {
    const auth = getApiAuth(c, "read");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "read", project.id);
    const rawLimit = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(rawLimit) ? rawLimit : 30;
    return c.json(await workflow.e2e.listRuns(auth.orgId, project.id, limit));
  });

  r.post("/:projectId/e2e-runs", async (c) => {
    const auth = getApiAuth(c, "write");
    const projectId = c.req.param("projectId");
    const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, projectId, tx));
    assertApiAccess(auth, "write", project.id);
    const input = await parseBody(c.req.raw, StartE2eRunSchema);
    const rawTrigger = c.req.header("x-sdlc-trigger-source")?.trim().toLowerCase();
    const triggerSource: E2eTriggerSource =
      rawTrigger === "github_actions"
        ? "github_actions"
        : rawTrigger === "mcp"
          ? "mcp"
          : auth.authMethod === "token"
            ? "api"
            : "ui";
    const run = await workflow.e2e.startRun(auth.orgId, project.id, input, triggerSource);
    return c.json(run, 201);
  });

  return r;
}

/** Org-role gate for browser sessions; API tokens are governed by their token role instead. */
function requireOrgAdmin(auth: AuthContext, action: string): void {
  if (auth.authMethod === "token") return;
  if (!hasOrgRole(auth.role, "admin")) {
    throw new HttpError(403, `${action} requires admin role or higher`);
  }
}

/**
 * Secret writes embedded in project create/update payloads: never over API tokens, and (for an
 * existing project) only by org admins, matching the dedicated secret routes.
 */
function assertSecretWriteAllowed(
  auth: AuthContext,
  secrets: Record<string, unknown> | undefined,
  requireAdmin: boolean,
): void {
  if (!secrets || Object.keys(secrets).length === 0) return;
  if (auth.authMethod === "token") {
    throw new HttpError(403, "Secrets cannot be written with an API token; manage them in the browser.");
  }
  if (requireAdmin && !hasOrgRole(auth.role, "admin")) {
    throw new HttpError(403, "Managing project secrets requires admin role or higher");
  }
}

async function readSettings(
  deps: Deps,
  workflow: WorkflowService,
  orgId: string,
  projectIdOrSlug: string,
): Promise<ProjectSettings> {
  let runtime = await deps.registry.forProject(orgId, projectIdOrSlug);
  let missingRepoAccessLogin: string | null = null;
  if (!runtime.primaryRepo.githubInstallationId && deps.githubApp.isEnabled()) {
    try {
      const outcome = await deps.githubApp.autoLinkProjectIfUnlinked(orgId, runtime.project);
      if (outcome.status === "linked") {
        deps.registry.invalidateProject(runtime.project.id);
        runtime = await deps.registry.forProject(orgId, runtime.project.id);
      } else if (outcome.status === "repo_access_missing") {
        missingRepoAccessLogin = outcome.installation.accountLogin;
      }
    } catch {
      // Best-effort lazy auto-link; fall through to standard connection check.
    }
  }
  const { project, config } = runtime;
  const vcsToken = await runtime.resolveVcsToken();
  const [github, metaBundle, projectActive, orgActive, sandboxImageStatus, mainPreview] = await Promise.all([
    !vcsToken && missingRepoAccessLogin
      ? Promise.resolve({
          ok: false,
          error: `GitHub App installation for "${missingRepoAccessLogin}" is connected to this organization, but does not have access to ${runtime.primaryRepo.owner}/${runtime.primaryRepo.repo}. Grant repository access in GitHub App settings, then click Re-read.`,
        })
      : runtime.vcs.testConnection({ owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo }, vcsToken),
    deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [secretsMeta, orgSecretsMeta, orgRows] = await Promise.all([
        listProjectSecretsMeta(orgId, project.id, tx),
        listOrgSecretsMeta(orgId, tx),
        tx
          .select({ maxConcurrentTasks: organizations.maxConcurrentTasks })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1),
      ]);
      return { secretsMeta, orgSecretsMeta, orgRow: orgRows[0] ?? null };
    }),
    workflow.activeTasks(orgId, project.id),
    workflow.activeTasks(orgId),
    readSandboxImageStatus(deps),
    workflow.preview.getProjectMainPreview(orgId, project.id),
  ]);

  const activeTasks = projectActive.map((t) => ({
    id: t.id,
    title: t.title,
    stageId: t.stageId,
    stageKind: TaskStageKindSchema.parse(t.stageKind),
  }));

  const githubInstallation = runtime.installation
    ? GitHubInstallationDtoSchema.parse({
        id: runtime.installation.id,
        orgId: runtime.installation.orgId,
        installationId: runtime.installation.installationId,
        accountLogin: runtime.installation.accountLogin,
        accountType: runtime.installation.accountType,
        accountAvatarUrl: runtime.installation.accountAvatarUrl,
        repositorySelection: runtime.installation.repositorySelection,
        suspendedAt: runtime.installation.suspendedAt ? runtime.installation.suspendedAt.toISOString() : null,
        createdAt: runtime.installation.createdAt.toISOString(),
      })
    : null;

  const detail: ProjectDetail = {
    id: project.id,
    orgId: project.orgId,
    slug: project.slug,
    previewSlug: project.previewSlug,
    name: project.name,
    owner: runtime.primaryRepo.owner,
    repo: runtime.primaryRepo.repo,
    defaultBranch: runtime.primaryRepo.defaultBranch,
    githubInstallationId: runtime.primaryRepo.githubInstallationId,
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
    githubInstallation,
    repos: runtime.repos.map((repo) => toProjectRepoSummary(repo, runtime)),
    secrets: metaBundle.secretsMeta,
    orgSecrets: metaBundle.orgSecretsMeta,
    sandboxImageStatus,
    fakes: env.SDLC_FAKES,
    activeTasks,
    activeTaskCount: activeTasks.length,
    maxConcurrentTasks: project.maxConcurrentTasks,
    orgActiveTaskCount: orgActive.length,
    maxOrgConcurrentTasks: metaBundle.orgRow?.maxConcurrentTasks ?? 4,
    mainPreview,
  };
}

function toProjectRepoSummary(repo: ProjectRepoRecord, runtime: ProjectRuntime): ProjectRepoSummary {
  // Only the primary repo can have a loaded installation until non-primary repos exist.
  const installation = repo.isPrimary ? runtime.installation : null;
  let connection: ProjectRepoSummary["connection"] = "unconnected";
  if (repo.githubInstallationId && installation) {
    connection = installation.suspendedAt ? "installation_suspended" : "installation";
  } else if (runtime.secrets.GITHUB_TOKEN) {
    connection = "token_fallback";
  }
  return {
    key: repo.key,
    owner: repo.owner,
    repo: repo.repo,
    defaultBranch: repo.defaultBranch,
    isPrimary: repo.isPrimary,
    position: repo.position,
    githubInstallationId: repo.githubInstallationId,
    connection,
  };
}

async function readSandboxImageStatus(deps: Deps): Promise<SandboxImageStatus> {
  return deps.executionPlane.checkRuntimeHealth();
}

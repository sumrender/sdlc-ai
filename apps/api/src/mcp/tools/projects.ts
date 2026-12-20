import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  MaxConcurrentTasksSchema,
  ProjectConfigV3Schema,
  ProjectModelsUpdateSchema,
  ProjectSlugSchema,
  RepositorySchema,
  TaskStageKindSchema,
  UpdateProjectSettingsSchema,
  type ProjectConfigV3,
} from "@sdlc-ai/shared";
import { organizations } from "../../db/schema.js";
import { HttpError } from "../../errors.js";
import {
  archiveProjectRecord,
  createProjectRecord,
  deleteProjectRecord,
  restoreProjectRecord,
  updateProjectRecord,
  updateProjectSettingsRecord,
} from "../../pipeline/projects-service.js";
import { listProjects, requireProject } from "../../pipeline/tasks.js";
import { buildProjectLinks } from "../links.js";
import {
  assertMcpRole,
  assertProjectAccess,
  assertUnrestrictedAdmin,
  canAccessProject,
} from "../tokens.js";
import {
  PROJECT_CONFIG_GUIDE,
  STARTER_PROJECT_CONFIG_V3,
  computeMissingSecrets,
  projectSettingsUrl,
  runMcpTool,
  type McpToolContext,
} from "./shared.js";

export function registerProjectTools({ server, auth, opts }: McpToolContext): void {
  const { deps, workflow, controlPlaneUrl } = opts;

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
      description:
        "Update a project's concurrency cap (maxConcurrentTasks) and/or default agent models without replacing its full ProjectConfigV3.",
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
}

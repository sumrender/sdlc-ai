import { z } from "zod";
import { buildMcpProjectOnboardingPrompt } from "@sdlc-ai/shared";
import { env } from "../../env.js";
import { resolveAvailableModelsForOrg } from "../../integrations/models-resolver.js";
import { requireProject, requireTask } from "../../pipeline/tasks.js";
import { buildOrgLinks, buildProjectLinks, buildTaskLinks, type TaskLinks } from "../links.js";
import { assertMcpRole, assertProjectAccess } from "../tokens.js";
import { PROJECT_CONFIG_GUIDE, runMcpTool, type McpToolContext } from "./shared.js";

export function registerModelsAndPrompts({ server, auth, opts }: McpToolContext): void {
  const { deps, controlPlaneUrl } = opts;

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

  // ---- Discovery & Deep-Link Helpers ---------------------------------------
  server.registerTool(
    "list_models",
    {
      title: "List Available Models",
      description:
        "List available LLM model IDs for configuring project agent.models (optionally scoped to a project's configured provider keys).",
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
}

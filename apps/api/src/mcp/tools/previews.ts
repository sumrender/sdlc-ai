import { z } from "zod";
import {
  ExtendPreviewSchema,
  MAX_PREVIEW_TTL_MINUTES,
  MIN_PREVIEW_TTL_MINUTES,
  StartProjectPreviewSchema,
  redactSecrets,
} from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import { requireProject, requireTask } from "../../pipeline/tasks.js";
import { buildProjectLinks, buildTaskLinks } from "../links.js";
import { assertMcpRole, assertProjectAccess } from "../tokens.js";
import { runMcpTool, taskUiUrl, type McpToolContext } from "./shared.js";

export function registerPreviewTools({ server, auth, opts }: McpToolContext): void {
  const { deps, workflow, controlPlaneUrl } = opts;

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
}

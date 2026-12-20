import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  CreateTaskSchema,
  DeleteTaskSchema,
  PauseTaskSchema,
  ResumeTaskSchema,
} from "@sdlc-ai/shared";
import { artifacts } from "../../db/schema.js";
import { requireProject, requireTask, toArtifactDto } from "../../pipeline/tasks.js";
import { buildTaskLinks, normalizeBaseUrl } from "../links.js";
import { assertMcpRole, assertProjectAccess, canAccessProject } from "../tokens.js";
import {
  buildNextActionHint,
  formatToolError,
  runMcpTool,
  taskUiUrl,
  type McpToolContext,
} from "./shared.js";

export function registerTaskTools({ server, auth, opts }: McpToolContext): void {
  const { deps, workflow, controlPlaneUrl } = opts;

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
}

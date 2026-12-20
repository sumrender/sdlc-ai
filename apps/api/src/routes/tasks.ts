import { and, asc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  AnswerQuestionSchema,
  CreatePreviewSessionSchema,
  CreateTaskSchema,
  DecideReviewSchema,
  DeleteTaskSchema,
  ExtendPreviewSchema,
  HumanReviewSchema,
  PauseTaskSchema,
  ResumeTaskSchema,
  SendReviewBackSchema,
  StartPreviewSchema,
  SteerTaskSchema,
  UpdateReviewSchema,
  type McpTokenRole,
} from "@sdlc-ai/shared";
import {
  assertApiAccess,
  getApiAuth,
  getAuth,
  isProjectScopedToken,
  tokenProjectScope,
  type AuthContext,
} from "../auth/middleware.js";
import { artifacts, testRuns } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { Deps } from "../pipeline/deps.js";
import { isUuid, requireProject, requireTask, toArtifactDto } from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { streamArtifactResponse, streamReportFileResponse } from "./artifact-response.js";
import { parseBody } from "./body.js";
import { streamPreviewLogsResponse } from "./preview-logs.js";

export function taskRoutes(deps: Deps, workflow: WorkflowService) {
  const r = new Hono();

  /**
   * Auth for `/:id/...` task routes. Browser sessions pass through; API tokens must hold
   * `tokenRole`, and project-scoped tokens must cover the task's project.
   */
  async function authorizeTask(c: Context, tokenRole: McpTokenRole): Promise<AuthContext> {
    const auth = getApiAuth(c, tokenRole);
    if (isProjectScopedToken(auth)) {
      const task = await deps.dbScope
        .forOrg(auth.orgId)
        .query((tx) => requireTask(auth.orgId, c.req.param("id") ?? "", tx, deps.bus));
      assertApiAccess(auth, tokenRole, task.projectId);
    }
    return auth;
  }

  r.get("/", async (c) => {
    const auth = getApiAuth(c, "read");
    const scope = tokenProjectScope(auth);
    const tasks = await workflow.listTasks(auth.orgId, c.req.query("projectId") || undefined);
    return c.json(scope ? tasks.filter((t) => scope.includes(t.projectId)) : tasks);
  });

  r.post("/", async (c) => {
    const auth = getApiAuth(c, "write");
    const input = await parseBody(c.req.raw, CreateTaskSchema);
    if (isProjectScopedToken(auth)) {
      const project = await deps.dbScope
        .forOrg(auth.orgId)
        .query((tx) => requireProject(auth.orgId, input.projectId, tx));
      assertApiAccess(auth, "write", project.id);
    }
    const task = await workflow.createTask(auth.orgId, input);
    return c.json(await workflow.boardTask(auth.orgId, task.id), 201);
  });

  r.get("/:id", async (c) => {
    const auth = await authorizeTask(c, "read");
    return c.json(await workflow.taskDetail(auth.orgId, c.req.param("id")));
  });

  r.post("/:id/start", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    await workflow.start(auth.orgId, id);
    return c.json(await workflow.boardTask(auth.orgId, id));
  });

  r.post("/:id/retry", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    await workflow.retry(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/retry-with-new-branch", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    await workflow.retryWithNewBranch(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/send-back", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    await workflow.sendBackToDevelopment(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/stop", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    await workflow.stop(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/pause", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, PauseTaskSchema);
    await workflow.pauseTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/resume", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, ResumeTaskSchema);
    await workflow.resumeTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/steer", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, SteerTaskSchema);
    await workflow.steerTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.delete("/:id", async (c) => {
    const auth = await authorizeTask(c, "write");
    const input = await parseBody(c.req.raw, DeleteTaskSchema);
    const result = await workflow.deleteTask(auth.orgId, c.req.param("id"), input);
    return c.json(result);
  });

  r.post("/:id/questions/:questionId/answer", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, AnswerQuestionSchema);
    await workflow.answerQuestion(auth.orgId, id, c.req.param("questionId"), input.answer);
    return c.json(await workflow.boardTask(auth.orgId, id));
  });

  r.post("/:id/approvals/:approvalId/decide", async (c) => {
    // Human decisions are browser-only: API tokens are rejected by getAuth.
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, HumanReviewSchema);
    await workflow.decideApproval(auth.orgId, id, c.req.param("approvalId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/human-review", async (c) => {
    // Human decisions are browser-only: API tokens are rejected by getAuth.
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, HumanReviewSchema);
    await workflow.humanReviewAction(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/reviews/:reviewId/decision", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, DecideReviewSchema);
    await workflow.decideReview(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.patch("/:id/reviews/:reviewId", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, UpdateReviewSchema);
    await workflow.updateReview(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/reviews/:reviewId/send-back", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, SendReviewBackSchema);
    await workflow.sendReviewBackToDeveloper(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.get("/:id/artifacts", async (c) => {
    const auth = await authorizeTask(c, "read");
    const taskId = c.req.param("id");
    const rows = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const task = await requireTask(auth.orgId, taskId, tx, deps.bus);
      return tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.orgId, auth.orgId), eq(artifacts.taskId, task.id)))
        .orderBy(asc(artifacts.createdAt));
    });
    return c.json(rows.map(toArtifactDto));
  });

  r.get("/:id/artifacts/:artifactId/content", async (c) => {
    const auth = await authorizeTask(c, "read");
    const taskId = c.req.param("id");
    const artifactId = c.req.param("artifactId");
    if (!isUuid(taskId) || !isUuid(artifactId)) {
      throw new HttpError(404, "Artifact not found");
    }

    const row = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, taskId), eq(artifacts.orgId, auth.orgId)))
        .limit(1);
      return found ?? null;
    });
    if (!row || row.taskId !== taskId || !row.storageKey.startsWith(`orgs/${auth.orgId}/`)) {
      throw new HttpError(404, "Artifact not found");
    }

    return streamArtifactResponse(c, deps.artifacts, auth.orgId, row);
  });

  r.get("/:id/test-runs/:testRunId/report/:filePath{.+}", async (c) => {
    const auth = await authorizeTask(c, "read");
    const taskId = c.req.param("id");
    const testRunId = c.req.param("testRunId");
    if (!isUuid(taskId) || !isUuid(testRunId)) {
      throw new HttpError(404, "Test Run not found");
    }

    const { task, run } = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const foundTask = await requireTask(auth.orgId, taskId, tx, deps.bus);
      const [foundRun] = await tx
        .select({ id: testRuns.id })
        .from(testRuns)
        .where(and(eq(testRuns.id, testRunId), eq(testRuns.taskId, foundTask.id), eq(testRuns.orgId, auth.orgId)))
        .limit(1);
      return { task: foundTask, run: foundRun ?? null };
    });
    if (!run) throw new HttpError(404, "Test Run not found");

    return streamReportFileResponse(
      c,
      deps.artifacts,
      auth.orgId,
      `tasks/${task.id}/runs/${run.id}`,
      c.req.param("filePath"),
    );
  });

  r.get("/:id/preview", async (c) => {
    const auth = await authorizeTask(c, "read");
    const taskId = c.req.param("id");
    const task = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
    return c.json(await workflow.preview.getLatestForTask(auth.orgId, task.id));
  });

  r.post("/:id/preview/start", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, StartPreviewSchema);
    return c.json(await workflow.preview.startPreview(auth.orgId, id, input), 201);
  });

  r.post("/:id/preview/stop", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    return c.json(await workflow.preview.stopPreview(auth.orgId, id));
  });

  r.post("/:id/preview/extend", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, ExtendPreviewSchema);
    return c.json(await workflow.preview.extendPreview(auth.orgId, id, input.minutes));
  });

  r.post("/:id/preview/session", async (c) => {
    const auth = await authorizeTask(c, "read");
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, CreatePreviewSessionSchema);
    return c.json(await workflow.preview.createOpenSession(auth.orgId, id, input.target));
  });

  r.post("/:id/preview/promote", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    return c.json(await workflow.preview.promotePreview(auth.orgId, id));
  });

  r.post("/:id/preview/demote", async (c) => {
    const auth = await authorizeTask(c, "write");
    const id = c.req.param("id");
    return c.json(await workflow.preview.demotePreview(auth.orgId, id));
  });

  r.get("/:id/preview/logs", async (c) => {
    const auth = await authorizeTask(c, "read");
    const { preview, services, sidecars, secretValues } = await workflow.preview.getPreviewLogsContext(
      auth.orgId,
      c.req.param("id"),
    );
    if (!preview) {
      throw new HttpError(404, "No preview found for this task");
    }

    return streamPreviewLogsResponse(c, deps, workflow, {
      preview,
      services,
      sidecars,
      secretValues,
    });
  });

  return r;
}

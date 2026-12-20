import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { RunKindSchema, type BoardTask, type RunKind, type TaskDetail } from "@sdlc-ai/shared";
import {
  agentChatItems,
  agentRunCommands,
  agentRuns,
  approvals,
  artifacts,
  deployments,
  events,
  questions,
  reviews,
  taskSandboxes,
  tasks,
  testRuns,
  type AgentRunRow,
  type ApprovalRow,
  type QuestionRow,
  type TaskRow,
  type TestRunRow,
} from "../../db/schema.js";
import type { DbExecutor } from "../../db/tenant.js";
import { HttpError } from "../../errors.js";
import { buildTaskDetailDto, requireProject, requireTask, toQuestionDto, toTaskSummary } from "../tasks.js";
import { MAX_BOARD_TERMINAL_TASKS, IN_ARRAY_CHUNK_SIZE, chunk } from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** Read models for the board and Task detail views (`listTasks`, `boardTask`, `taskDetail`). */
export class TaskReadModelService {
  constructor(private readonly ctx: WorkflowContext) {}

  /**
   * Board list. Every Task that is still in play is returned; finished history (DONE) is capped at the
   * `MAX_BOARD_TERMINAL_TASKS` most recently updated, so the response and its lookups stay bounded as
   * a project accumulates completed Tasks. The response shape is unchanged.
   */
  async listTasks(orgId: string, projectIdOrSlug?: string): Promise<BoardTask[]> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const loaded = await orgDb.query(async (tx) => {
      let resolvedProjectId: string | undefined;
      if (projectIdOrSlug) {
        const project = await requireProject(orgId, projectIdOrSlug, tx);
        resolvedProjectId = project.id;
      }
      const scopeCond = resolvedProjectId
        ? and(eq(tasks.orgId, orgId), eq(tasks.projectId, resolvedProjectId))
        : eq(tasks.orgId, orgId);

      const [openRows, doneRows] = await Promise.all([
        tx.select().from(tasks).where(and(scopeCond, ne(tasks.stageKind, "DONE"))),
        tx
          .select()
          .from(tasks)
          .where(and(scopeCond, eq(tasks.stageKind, "DONE")))
          .orderBy(desc(tasks.updatedAt))
          .limit(MAX_BOARD_TERMINAL_TASKS),
      ]);
      const taskRows = [...openRows, ...doneRows].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
      return { rows: taskRows, ...(await this.loadBoardActivity(tx, taskRows)) };
    });

    return this.toBoardTasks(loaded.rows, loaded);
  }

  /** Active runs and pending questions / approvals for `taskRows`; only Tasks that can have any are queried. */
  private async loadBoardActivity(
    tx: DbExecutor,
    taskRows: readonly TaskRow[],
  ): Promise<{
    activeAgentRuns: AgentRunRow[];
    activeTestRuns: TestRunRow[];
    pendingQuestions: QuestionRow[];
    pendingApprovals: ApprovalRow[];
  }> {
    const activity = {
      activeAgentRuns: [] as AgentRunRow[],
      activeTestRuns: [] as TestRunRow[],
      pendingQuestions: [] as QuestionRow[],
      pendingApprovals: [] as ApprovalRow[],
    };
    // A Task in TODO or DONE has no live run and nothing pending on its current stage.
    const liveIds = taskRows.filter((t) => t.stageKind !== "TODO" && t.stageKind !== "DONE").map((t) => t.id);
    for (const ids of chunk(liveIds, IN_ARRAY_CHUNK_SIZE)) {
      const [agents, tests, pendingQs, pendingAps] = await Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(and(inArray(agentRuns.taskId, ids), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .orderBy(asc(agentRuns.createdAt)),
        tx
          .select()
          .from(testRuns)
          .where(and(inArray(testRuns.taskId, ids), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
          .orderBy(asc(testRuns.createdAt)),
        tx
          .select()
          .from(questions)
          .where(and(inArray(questions.taskId, ids), eq(questions.status, "PENDING"))),
        tx
          .select()
          .from(approvals)
          .where(and(inArray(approvals.taskId, ids), eq(approvals.status, "PENDING"))),
      ]);
      activity.activeAgentRuns.push(...agents);
      activity.activeTestRuns.push(...tests);
      activity.pendingQuestions.push(...pendingQs);
      activity.pendingApprovals.push(...pendingAps);
    }
    return activity;
  }

  private toBoardTasks(
    rows: readonly TaskRow[],
    activity: {
      activeAgentRuns: readonly AgentRunRow[];
      activeTestRuns: readonly TestRunRow[];
      pendingQuestions: readonly QuestionRow[];
      pendingApprovals: readonly ApprovalRow[];
    },
  ): BoardTask[] {
    // First active run per Task, in the creation order the queries return.
    const agentByTask = new Map<string, AgentRunRow>();
    for (const r of [...activity.activeAgentRuns].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())) {
      if (!agentByTask.has(r.taskId)) agentByTask.set(r.taskId, r);
    }
    const testByTask = new Map<string, TestRunRow>();
    for (const r of [...activity.activeTestRuns].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())) {
      if (!testByTask.has(r.taskId)) testByTask.set(r.taskId, r);
    }
    const { pendingQuestions, pendingApprovals } = activity;

    return rows.map((t) => {
      const activeAgent = agentByTask.get(t.id);
      const activeTest = testByTask.get(t.id);
      const pendingQ = pendingQuestions.find(
        (q) => q.taskId === t.id && q.stageId === t.stageId && q.stageVisit === t.stageVisit,
      );
      const pendingAp = pendingApprovals.find(
        (a) => a.taskId === t.id && a.stageId === t.stageId && a.stageVisit === t.stageVisit,
      );

      let activeRunKind: RunKind | null = null;
      let activeReviewerId: string | null = null;
      let activeComponentId: string | null = null;

      if (activeAgent) {
        activeRunKind = RunKindSchema.parse(activeAgent.agent);
        activeReviewerId = activeAgent.reviewerId;
        activeComponentId = activeAgent.componentId;
      } else if (activeTest) {
        activeRunKind =
          t.stageKind === "COMMAND_GATE"
            ? "COMMAND_GATE"
            : t.stageKind === "GITHUB_CHECKS"
              ? "GITHUB_CHECKS"
              : "VERIFY";
        activeComponentId = activeTest.componentId;
      }

      return {
        ...toTaskSummary(t),
        activeRunKind,
        activeReviewerId,
        activeComponentId,
        pendingQuestion: pendingQ ? toQuestionDto(pendingQ) : null,
        pendingApprovalId: pendingAp?.id ?? null,
      };
    });
  }

  async boardTask(orgId: string, taskId: string): Promise<BoardTask> {
    const loaded = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const taskRow = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
      return { taskRow, ...(await this.loadBoardActivity(tx, [taskRow])) };
    });
    const [boardTask] = this.toBoardTasks([loaded.taskRow], loaded);
    if (!boardTask) throw new HttpError(404, "Task not found");
    return boardTask;
  }

  async taskDetail(orgId: string, taskId: string): Promise<TaskDetail> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const [{ task, runs, commands, chatItems, availableSkills, tests, qs, rvs, aps, deps, arts, evs }, preview] = await Promise.all([
      orgDb.query(async (tx) => {
        const taskRow = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
        const [
          agentRunRows,
          commandRows,
          chatRows,
          sandboxRows,
          testRunRows,
          questionRows,
          reviewRows,
          approvalRows,
          deploymentRows,
          artifactRows,
          eventRows,
        ] = await Promise.all([
          tx.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)).orderBy(asc(agentRuns.createdAt)),
          tx
            .select()
            .from(agentRunCommands)
            .where(eq(agentRunCommands.taskId, taskId))
            .orderBy(asc(agentRunCommands.seq)),
          tx
            .select()
            .from(agentChatItems)
            .where(eq(agentChatItems.taskId, taskId))
            .orderBy(asc(agentChatItems.createdAt), asc(agentChatItems.seq))
            .limit(500),
          tx
            .select({ availableSkills: taskSandboxes.availableSkills })
            .from(taskSandboxes)
            .where(eq(taskSandboxes.taskId, taskId))
            .orderBy(desc(taskSandboxes.startedAt))
            .limit(1),
          tx.select().from(testRuns).where(eq(testRuns.taskId, taskId)).orderBy(asc(testRuns.createdAt)),
          tx.select().from(questions).where(eq(questions.taskId, taskId)).orderBy(asc(questions.createdAt)),
          tx.select().from(reviews).where(eq(reviews.taskId, taskId)).orderBy(asc(reviews.createdAt)),
          tx.select().from(approvals).where(eq(approvals.taskId, taskId)).orderBy(asc(approvals.createdAt)),
          tx.select().from(deployments).where(eq(deployments.taskId, taskId)).orderBy(asc(deployments.createdAt)),
          tx.select().from(artifacts).where(eq(artifacts.taskId, taskId)).orderBy(asc(artifacts.createdAt)),
          tx.select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.createdAt)),
        ]);
        return {
          task: taskRow,
          runs: agentRunRows,
          commands: commandRows,
          chatItems: chatRows,
          availableSkills: sandboxRows[0]?.availableSkills ?? [],
          tests: testRunRows,
          qs: questionRows,
          rvs: reviewRows,
          aps: approvalRows,
          deps: deploymentRows,
          arts: artifactRows,
          evs: eventRows,
        };
      }),
      this.ctx.preview.getLatestForTask(orgId, taskId),
    ]);

    return buildTaskDetailDto(task, {
      agentRuns: runs,
      runCommands: commands,
      chatItems,
      availableSkills,
      testRuns: tests,
      questions: qs,
      reviews: rvs,
      approvals: aps,
      deployments: deps,
      preview,
      artifacts: arts,
      events: evs,
    });
  }
}

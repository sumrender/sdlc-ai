import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  RunKindSchema,
  pauseAvailability,
  resumeAvailability,
  steerAvailability,
  type ChatDeliveryMode,
  type PauseTaskInput,
  type ResumeTaskInput,
  type SteerTaskInput,
  type WorkerControlResponse,
  type WorkerStateReport,
} from "@sdlc-ai/shared";
import {
  agentChatItems,
  agentRunCommands,
  agentRuns,
  tasks,
  type AgentChatItemRow,
  type AgentRunCommandRow,
  type TaskRow,
} from "../../db/schema.js";
import { env } from "../../env.js";
import { HttpError } from "../../errors.js";
import { classifyPricingTier, computeCostUsd, getCachedModelPricing } from "../../integrations/opencode-models.js";
import {
  acquireTaskLock,
  isActiveRun,
  isUuid,
  reconcileAgentRunUsage,
  requireTask,
  toAgentChatItemDto,
  toAgentRunCommandDto,
  toTaskSummary,
} from "../tasks.js";
import type { WorkflowContext } from "./context.js";

/** Live steering of running agents: pause / resume / steer commands and the worker control channel. */
export class LiveSteeringService {
  constructor(private readonly ctx: WorkflowContext) {}

  async pauseTask(orgId: string, taskId: string, input: PauseTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const result = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot pause a ${requested.status} Agent Run.`);
        }
        if (requested.status === "PAUSED") {
          throw new HttpError(409, "Agent Run is already PAUSED.");
        }
      }

      const avail = pauseAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) =>
          (r.status === "QUEUED" || r.status === "RUNNING") &&
          (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No active Agent Run matched pause request.");
      }

      const createdCommands: Array<{ runId: string; commandId: string; sandboxId: string | null }> = [];
      for (const run of targets) {
        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            orgId,
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind: "PAUSE",
            status: "PENDING",
          })
          .returning();

        await tx
          .update(agentRuns)
          .set({ controlState: "PAUSE_REQUESTED" })
          .where(eq(agentRuns.id, run.id));

        if (cmd) createdCommands.push({ runId: run.id, commandId: cmd.id, sandboxId: run.sandboxId });
      }

      return { task, createdCommands };
    });

    const scope = { orgId, projectId: result.task.projectId };
    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.ctx.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: "PAUSE",
          })
          .catch((err) => {
            console.warn(`[workflow] PAUSE control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
      await this.ctx.deps.bus.emit(
        taskId,
        "AGENT_PAUSE_REQUESTED",
        { agentRunId: item.runId, commandId: item.commandId },
        scope,
      );
    }

    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async resumeTask(orgId: string, taskId: string, input: ResumeTaskInput = {}): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const result = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot resume a ${requested.status} Agent Run.`);
        }
        if (requested.status !== "PAUSED") {
          throw new HttpError(409, `Agent Run is ${requested.status}, not PAUSED.`);
        }
      }

      const avail = resumeAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) => r.status === "PAUSED" && (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No PAUSED Agent Run matched resume request.");
      }

      const createdCommands: Array<{ runId: string; commandId: string; sandboxId: string | null }> = [];
      for (const run of targets) {
        await tx
          .update(agentRunCommands)
          .set({ status: "SUPERSEDED" })
          .where(
            and(
              eq(agentRunCommands.agentRunId, run.id),
              eq(agentRunCommands.kind, "PAUSE"),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          );

        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            orgId,
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind: "RESUME",
            status: "PENDING",
          })
          .returning();

        await tx
          .update(agentRuns)
          .set({ controlState: "RUNNING" })
          .where(eq(agentRuns.id, run.id));

        if (cmd) createdCommands.push({ runId: run.id, commandId: cmd.id, sandboxId: run.sandboxId });
      }

      return { task, createdCommands };
    });

    for (const item of result.createdCommands) {
      if (item.sandboxId) {
        void this.ctx.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: "RESUME",
          })
          .catch((err) => {
            console.warn(`[workflow] RESUME control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
    }

    // Note: worker polls GET /control and sends POST /state { state: "RUNNING" },
    // which emits AGENT_RUN_RESUMED and TASK_STATUS_CHANGED post-commit.
    return result.task;
  }

  async steerTask(orgId: string, taskId: string, input: SteerTaskInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (input.agentRunId && !isUuid(input.agentRunId)) {
      throw new HttpError(404, "Agent run not found");
    }

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const result = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const stageRuns = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, taskId),
            eq(agentRuns.stageId, task.stageId),
            eq(agentRuns.stageVisit, task.stageVisit),
          ),
        )
        .for("update");

      if (input.agentRunId) {
        const requested = stageRuns.find((r) => r.id === input.agentRunId);
        if (!requested) {
          throw new HttpError(404, "Agent Run not found in current stage.");
        }
        if (!isActiveRun(requested.status)) {
          throw new HttpError(409, `Cannot steer a ${requested.status} Agent Run.`);
        }
      }

      const avail = steerAvailability(toTaskSummary(task), {
        agentRuns: stageRuns.map((r) => ({
          ...r,
          agent: RunKindSchema.parse(r.agent),
          pausedAt: r.pausedAt ? r.pausedAt.toISOString() : null,
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          completedAt: r.completedAt ? r.completedAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
      });
      if (!avail.allowed) throw new HttpError(409, avail.reason);

      const targets = stageRuns.filter(
        (r) =>
          (r.status === "QUEUED" || r.status === "RUNNING" || r.status === "PAUSED") &&
          (!input.agentRunId || r.id === input.agentRunId),
      );
      if (targets.length === 0) {
        throw new HttpError(409, "No active or paused Agent Run matched steer request.");
      }
      if (!input.agentRunId && targets.length > 1) {
        throw new HttpError(
          409,
          "Multiple active Agent Runs exist; specify agentRunId to steer a specific run.",
        );
      }

      const createdCommands: Array<{
        runId: string;
        commandId: string;
        kind: "STEER" | "PAUSE_AND_STEER";
        delivery: ChatDeliveryMode;
        skillName: string | null;
        skillKind: "skill" | "command" | null;
        sandboxId: string | null;
        chatRow: AgentChatItemRow | null;
      }> = [];
      for (const run of targets) {
        const delivery: ChatDeliveryMode = input.delivery
          ? input.delivery
          : input.pauseFirst || run.status !== "PAUSED"
            ? "interrupt"
            : "steer";
        const kind =
          delivery === "interrupt" && (input.pauseFirst || run.status !== "PAUSED")
            ? ("PAUSE_AND_STEER" as const)
            : ("STEER" as const);
        const skillName = input.skill ?? null;
        const skillKind = skillName ? (input.skillKind ?? "skill") : null;

        const [seqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentRunCommands.seq}), 0)` })
          .from(agentRunCommands)
          .where(eq(agentRunCommands.agentRunId, run.id));
        const nextSeq = Number(seqRow?.maxSeq ?? 0) + 1;
        const [cmd] = await tx
          .insert(agentRunCommands)
          .values({
            orgId,
            agentRunId: run.id,
            taskId,
            seq: nextSeq,
            kind,
            message: input.message,
            delivery,
            skillName,
            skillKind,
            status: "PENDING",
          })
          .returning();

        const [chatSeqRow] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${agentChatItems.seq}), 0)` })
          .from(agentChatItems)
          .where(eq(agentChatItems.agentRunId, run.id));
        const nextChatSeq = Number(chatSeqRow?.maxSeq ?? 0) + 1;
        const [chatRow] = await tx
          .insert(agentChatItems)
          .values({
            orgId,
            taskId,
            agentRunId: run.id,
            seq: nextChatSeq,
            itemKey: null,
            kind: "user",
            role: "user",
            text: input.message,
            delivery,
            skillName,
          })
          .returning();

        if (run.status === "PAUSED" || run.controlState === "PAUSE_REQUESTED") {
          await tx
            .update(agentRunCommands)
            .set({ status: "SUPERSEDED" })
            .where(
              and(
                eq(agentRunCommands.agentRunId, run.id),
                eq(agentRunCommands.kind, "PAUSE"),
                inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
              ),
            );
          await tx
            .update(agentRuns)
            .set({ controlState: "RUNNING" })
            .where(eq(agentRuns.id, run.id));
        }

        if (cmd) {
          createdCommands.push({
            runId: run.id,
            commandId: cmd.id,
            kind,
            delivery,
            skillName,
            skillKind,
            sandboxId: run.sandboxId,
            chatRow: chatRow ?? null,
          });
        }
      }

      return { task, createdCommands };
    });

    const scope = { orgId, projectId: result.task.projectId };
    for (const item of result.createdCommands) {
      if (item.chatRow) {
        this.ctx.deps.bus.chat(taskId, toAgentChatItemDto(item.chatRow), scope);
      }
      if (item.sandboxId) {
        void this.ctx.sandboxManager
          .sendRunControl(item.sandboxId, {
            type: "RUN_CONTROL",
            runId: item.runId,
            commandId: item.commandId,
            kind: item.kind,
            message: input.message,
            delivery: item.delivery,
            skillName: item.skillName,
            skillKind: item.skillKind,
          })
          .catch((err) => {
            console.warn(`[workflow] ${item.kind} control for run ${item.runId} was not delivered to its sandbox:`, err);
          });
      }
      await this.ctx.deps.bus.emit(
        taskId,
        "AGENT_STEER_REQUESTED",
        {
          agentRunId: item.runId,
          commandId: item.commandId,
          kind: item.kind,
          delivery: item.delivery,
          skillName: item.skillName,
          message: input.message,
        },
        scope,
      );
    }

    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async getWorkerControl(runId: string): Promise<WorkerControlResponse | null> {
    if (!isUuid(runId)) return null;
    const [run] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select({ id: agentRuns.id, orgId: agentRuns.orgId, controlState: agentRuns.controlState })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1),
    );
    if (!run) return null;

    const commands = await this.ctx.deps.dbScope.forOrg(run.orgId).query((tx) =>
      tx
        .select()
        .from(agentRunCommands)
        .where(
          and(
            eq(agentRunCommands.agentRunId, runId),
            inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
          ),
        )
        .orderBy(asc(agentRunCommands.seq)),
    );

    return {
      controlState: run.controlState,
      commands: commands.map(toAgentRunCommandDto),
      maxIdlePauseMs: env.MAX_PAUSED_RUN_MIN * 60_000,
    };
  }

  async handleWorkerState(runId: string, report: WorkerStateReport): Promise<void> {
    if (!isUuid(runId)) return;

    const committed = await this.ctx.deps.dbScope.system().transaction(async (tx) => {
      // Take the per-task advisory lock BEFORE the agent_runs row lock to match
      // the ordering in pauseTask/resumeTask/steerTask. Taking the row lock
      // first here deadlocks (40P01) against a concurrent operator action that
      // already holds the advisory lock and is waiting for this row.
      const [runRef] = await tx
        .select({ taskId: agentRuns.taskId })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1);
      if (!runRef) return null;

      await acquireTaskLock(tx, runRef.taskId);

      const [run] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .for("update")
        .limit(1);
      if (!run || !isActiveRun(run.status)) return null;

      const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for("update").limit(1);
      if (!task) return null;

      const now = new Date();
      const ackIds = report.ackedCommandIds.filter(isUuid);
      const applyIds = report.appliedCommandIds.filter(isUuid);

      if (ackIds.length > 0) {
        await tx
          .update(agentRunCommands)
          .set({ status: "ACKED", ackedAt: now })
          .where(
            and(
              eq(agentRunCommands.agentRunId, runId),
              inArray(agentRunCommands.id, ackIds),
              eq(agentRunCommands.status, "PENDING"),
            ),
          );
      }

      let appliedCommands: AgentRunCommandRow[] = [];
      if (applyIds.length > 0) {
        appliedCommands = await tx
          .update(agentRunCommands)
          .set({ status: "APPLIED", ackedAt: sql`coalesce(${agentRunCommands.ackedAt}, now())`, appliedAt: now })
          .where(
            and(
              eq(agentRunCommands.agentRunId, runId),
              inArray(agentRunCommands.id, applyIds),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          )
          .returning();
      }

      const inputTokens = Math.max(run.inputTokens, report.usage?.inputTokens ?? 0);
      const outputTokens = Math.max(run.outputTokens, report.usage?.outputTokens ?? 0);
      const reasoningTokens = Math.max(run.reasoningTokens, report.usage?.reasoningTokens ?? 0);
      const cacheReadTokens = Math.max(run.cacheReadTokens, report.usage?.cacheReadTokens ?? 0);
      const cacheWriteTokens = Math.max(run.cacheWriteTokens, report.usage?.cacheWriteTokens ?? 0);

      const maxInput = Math.max(inputTokens, run.proxyInputTokens);
      const maxOutput = Math.max(outputTokens, run.proxyOutputTokens);
      const maxReasoning = Math.max(reasoningTokens, run.proxyReasoningTokens);
      const maxCacheRead = Math.max(cacheReadTokens, run.proxyCacheReadTokens);
      const maxCacheWrite = Math.max(cacheWriteTokens, run.proxyCacheWriteTokens);

      const pricingTier = classifyPricingTier(run.model);
      const computedCost = computeCostUsd(
        {
          inputTokens: maxInput,
          outputTokens: maxOutput,
          reasoningTokens: maxReasoning,
          cacheReadTokens: maxCacheRead,
          cacheWriteTokens: maxCacheWrite,
        },
        getCachedModelPricing(run.model),
        pricingTier,
      );
      const costUsd =
        pricingTier === "free"
          ? 0
          : pricingTier === "go"
            ? null
            : (computedCost ?? report.usage?.costUsd ?? run.costUsd ?? null);

      const patch: Partial<typeof agentRuns.$inferInsert> = {
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
        pricingTier,
      };
      if (report.opencodeSessionId) {
        patch.opencodeSessionId = report.opencodeSessionId;
      }

      let pausedNow = false;
      let resumedNow = false;
      let nextTaskStatus: "RUNNING" | "PAUSED" | null = null;
      const prevTaskStatus = task.status;

      if (report.state === "PAUSED" && run.status !== "PAUSED") {
        patch.status = "PAUSED";
        patch.controlState = "PAUSED";
        patch.pausedAt = now;
        pausedNow = true;

        const siblingRuns = await tx
          .select({ id: agentRuns.id, status: agentRuns.status })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.taskId, task.id),
              eq(agentRuns.stageId, task.stageId),
              eq(agentRuns.stageVisit, task.stageVisit),
              ne(agentRuns.id, run.id),
            ),
          );
        const anyOtherRunning = siblingRuns.some((r) => r.status === "QUEUED" || r.status === "RUNNING");
        if (!anyOtherRunning && task.status === "RUNNING") {
          await tx.update(tasks).set({ status: "PAUSED", updatedAt: now }).where(eq(tasks.id, task.id));
          nextTaskStatus = "PAUSED";
        }
      } else if (report.state === "RUNNING" && run.status === "PAUSED") {
        const pausedDelta = run.pausedAt ? Math.max(0, now.getTime() - run.pausedAt.getTime()) : 0;
        patch.status = "RUNNING";
        patch.controlState = "RUNNING";
        patch.pausedAt = null;
        patch.totalPausedMs = Math.max(report.totalPausedMs ?? 0, run.totalPausedMs + pausedDelta);
        resumedNow = true;

        if (task.status === "PAUSED") {
          await tx.update(tasks).set({ status: "RUNNING", updatedAt: now }).where(eq(tasks.id, task.id));
          nextTaskStatus = "RUNNING";
        }
      } else {
        if (report.state === "RUNNING" && run.status === "RUNNING" && run.controlState === "PAUSE_REQUESTED") {
          const [openPause] = await tx
            .select({ id: agentRunCommands.id })
            .from(agentRunCommands)
            .where(
              and(
                eq(agentRunCommands.agentRunId, run.id),
                eq(agentRunCommands.kind, "PAUSE"),
                inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
              ),
            )
            .limit(1);
          if (!openPause) {
            patch.controlState = "RUNNING";
          }
        }
        if (report.totalPausedMs !== undefined && report.totalPausedMs > run.totalPausedMs) {
          patch.totalPausedMs = report.totalPausedMs;
        }
      }

      const [updatedRun] = await tx
        .update(agentRuns)
        .set(patch)
        .where(eq(agentRuns.id, run.id))
        .returning();

      return {
        task,
        updatedRun: updatedRun ?? run,
        appliedCommands,
        pausedNow,
        resumedNow,
        prevTaskStatus,
        nextTaskStatus,
        hasUsageReport: Boolean(report.usage),
      };
    });

    if (!committed) return;

    const { task, updatedRun, appliedCommands, pausedNow, resumedNow, prevTaskStatus, nextTaskStatus, hasUsageReport } =
      committed;
    const scope = { orgId: task.orgId, projectId: task.projectId };

    if (pausedNow) {
      await this.ctx.deps.bus.emit(
        task.id,
        "AGENT_RUN_PAUSED",
        { agentRunId: updatedRun.id, opencodeSessionId: updatedRun.opencodeSessionId },
        scope,
      );
    }
    if (resumedNow) {
      await this.ctx.deps.bus.emit(
        task.id,
        "AGENT_RUN_RESUMED",
        {
          agentRunId: updatedRun.id,
          totalPausedMs: updatedRun.totalPausedMs,
        },
        scope,
      );
    }
    for (const cmd of appliedCommands) {
      if (cmd.kind === "STEER" || cmd.kind === "PAUSE_AND_STEER") {
        await this.ctx.deps.bus.emit(
          task.id,
          "AGENT_RUN_STEERED",
          {
            agentRunId: updatedRun.id,
            commandId: cmd.id,
            kind: cmd.kind,
            message: cmd.message,
          },
          scope,
        );
      }
    }
    if (nextTaskStatus && nextTaskStatus !== prevTaskStatus) {
      await this.ctx.deps.bus.emit(
        task.id,
        "TASK_STATUS_CHANGED",
        {
          status: nextTaskStatus,
          from: prevTaskStatus,
          to: nextTaskStatus,
          stageId: task.stageId,
          stageKind: task.stageKind,
          stageVisit: task.stageVisit,
        },
        scope,
      );
    }
    if (hasUsageReport) {
      this.ctx.deps.bus.usage(task.id, updatedRun.id, reconcileAgentRunUsage(updatedRun), scope);
    }
  }
}

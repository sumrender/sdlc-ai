import { and, eq, inArray, lte, sql } from "drizzle-orm";
import {
  RunKindSchema,
  redactSecrets,
  type ProjectConfigV3,
  type StageConfig,
  type TokenUsage,
  type Verdict,
  type WorkerChatBatch,
  type WorkerCompletePayload,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import {
  agentChatItems,
  agentRunCommands,
  agentRuns,
  artifacts,
  projects,
  reviews,
  tasks,
  testRuns,
  type AgentChatItemRow,
  type AgentRunRow,
  type ReviewRow,
  type TaskRow,
  type TestRunRow,
} from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import { classifyPricingTier, computeCostUsd, getCachedModelPricing } from "../../integrations/opencode-models.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import type { RecordArtifactInput } from "../../routes/internal.js";
import type { ProxyUsageDelta } from "../../routes/llm-usage-tap.js";
import {
  acquireTaskLock,
  failTask,
  isUuid,
  parseSnapshotConfig,
  reconcileAgentRunUsage,
  toAgentChatItemDto,
} from "../tasks.js";
import { notifyAgentRunCompleted, notifyTestRunCompleted } from "./stage-handler.js";
import { MAX_BUFFERED_LOG_BYTES } from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** Worker → control-plane callbacks: logs, chat, artifacts, proxy usage and run completion. */
export class WorkerCallbackHandler {
  constructor(private readonly ctx: WorkflowContext) {}

  private async resolveOrgIdForProject(projectId: string): Promise<string | null> {
    const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1),
    );
    return row?.orgId ?? null;
  }

  async getSecretsForRun(orgId: string, projectId: string, _runId: string): Promise<readonly string[]> {
    const runtime = await this.ctx.deps.registry.forProject(orgId, projectId);
    return Object.values(runtime.secrets);
  }

  async onWorkerLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    const spec = await this.ctx.peers.launcher.getRunSpec(runId);
    if (!spec) return;
    const orgId = this.ctx.state.runOrgIds.get(runId) ?? (await this.resolveOrgIdForProject(spec.projectId));
    if (!orgId) return;
    const isTestRun = spec.runKind === "VERIFY" || spec.runKind === "COMMAND_GATE";
    const ref = isTestRun ? { testRunId: runId } : { agentRunId: runId };

    // A failed lookup rejects the batch before anything is stored, since it could not be redacted.
    const runtime = await this.ctx.deps.registry.forProject(orgId, spec.projectId);
    const secretValues = Object.values(runtime.secrets);
    const shouldBuffer = this.ctx.state.activeRunSpecs.has(runId);

    let buf = shouldBuffer ? this.ctx.state.logBuffers.get(runId) : undefined;
    if (shouldBuffer && !buf) {
      buf = { chunks: [], bytes: 0 };
      this.ctx.state.logBuffers.set(runId, buf);
    }

    for (const entry of batch.entries) {
      const safeLine = redactSecrets(entry.line, secretValues);
      this.ctx.deps.bus.output(spec.taskId, ref, safeLine, { orgId, projectId: spec.projectId });
      if (buf) {
        const formatted = `${entry.at} [${entry.stream}] ${safeLine}\n`;
        if (buf.bytes + formatted.length <= MAX_BUFFERED_LOG_BYTES) {
          buf.chunks.push(formatted);
          buf.bytes += formatted.length;
        }
      }
    }
  }

  async onWorkerChat(runId: string, batch: WorkerChatBatch): Promise<void> {
    if (!isUuid(runId) || batch.events.length === 0) return;
    const spec = await this.ctx.peers.launcher.getRunSpec(runId);
    if (!spec) return;
    const orgId = this.ctx.state.runOrgIds.get(runId) ?? (await this.resolveOrgIdForProject(spec.projectId));
    if (!orgId) return;

    // A failed lookup rejects the batch before anything is stored, since it could not be redacted.
    const runtime = await this.ctx.deps.registry.forProject(orgId, spec.projectId);
    const secretValues = Object.values(runtime.secrets);
    const redactVal = (val: unknown): unknown => {
      if (typeof val === "string") return redactSecrets(val, secretValues);
      if (Array.isArray(val)) return val.map(redactVal);
      if (val !== null && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = redactVal(v);
        }
        return out;
      }
      return val;
    };
    const capText = (s: string, maxChars: number): string =>
      s.length <= maxChars ? s : `${s.slice(0, maxChars)}\n… [truncated]`;

    const persistedRows: AgentChatItemRow[] = [];
    await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, spec.taskId);
      for (const ev of batch.events) {
        const safeText = capText(redactSecrets(ev.text, secretValues), 64_000);
        const safeOutput =
          ev.toolOutput !== undefined && ev.toolOutput !== null
            ? capText(redactSecrets(ev.toolOutput, secretValues), 64_000)
            : null;
        const safeInput =
          ev.toolInput !== undefined && ev.toolInput !== null
            ? (redactVal(ev.toolInput) as Record<string, unknown>)
            : null;
        const now = new Date();
        const createdAt = Number.isFinite(Date.parse(ev.at)) ? new Date(ev.at) : now;
        const itemKey = ev.itemKey ?? null;

        if (itemKey) {
          const [row] = await tx
            .insert(agentChatItems)
            .values({
              orgId,
              taskId: spec.taskId,
              agentRunId: runId,
              seq: ev.seq,
              itemKey,
              kind: ev.kind,
              role: ev.role,
              text: safeText,
              toolName: ev.toolName ?? null,
              toolStatus: ev.toolStatus ?? null,
              toolInput: safeInput,
              toolOutput: safeOutput,
              durationMs: ev.durationMs ?? null,
              delivery: ev.delivery ?? null,
              skillName: ev.skillName ?? null,
              createdAt,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [agentChatItems.agentRunId, agentChatItems.itemKey],
              targetWhere: sql`${agentChatItems.itemKey} is not null`,
              set: {
                seq: ev.seq,
                kind: ev.kind,
                text: safeText,
                ...(ev.toolName !== undefined ? { toolName: ev.toolName } : {}),
                ...(ev.toolStatus !== undefined ? { toolStatus: ev.toolStatus } : {}),
                ...(ev.toolInput !== undefined ? { toolInput: safeInput } : {}),
                ...(ev.toolOutput !== undefined ? { toolOutput: safeOutput } : {}),
                ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
                updatedAt: now,
              },
            })
            .returning();
          if (row) persistedRows.push(row);
        } else {
          const [row] = await tx
            .insert(agentChatItems)
            .values({
              orgId,
              taskId: spec.taskId,
              agentRunId: runId,
              seq: ev.seq,
              itemKey: null,
              kind: ev.kind,
              role: ev.role,
              text: safeText,
              toolName: ev.toolName ?? null,
              toolStatus: ev.toolStatus ?? null,
              toolInput: safeInput,
              toolOutput: safeOutput,
              durationMs: ev.durationMs ?? null,
              delivery: ev.delivery ?? null,
              skillName: ev.skillName ?? null,
              createdAt,
              updatedAt: now,
            })
            .returning();
          if (row) persistedRows.push(row);
        }
      }
    });

    const scope = { orgId, projectId: spec.projectId };
    for (const row of persistedRows) {
      const dto = toAgentChatItemDto(row);
      const isLarge = Boolean((dto.toolOutput && dto.toolOutput.length > 2000) || dto.text.length > 4000);
      this.ctx.deps.bus.chat(spec.taskId, dto, scope, isLarge);
    }
  }

  async recordArtifact(input: RecordArtifactInput): Promise<void> {
    const resolved = await this.ctx.deps.dbScope.system().query(async (tx) => {
      const [agentRun] = await tx
        .select({ id: agentRuns.id, orgId: agentRuns.orgId })
        .from(agentRuns)
        .where(eq(agentRuns.id, input.runId))
        .limit(1);
      if (agentRun) {
        return { orgId: agentRun.orgId, isAgent: true };
      }
      const [testRun] = await tx
        .select({ orgId: testRuns.orgId })
        .from(testRuns)
        .where(eq(testRuns.id, input.runId))
        .limit(1);
      if (testRun) {
        return { orgId: testRun.orgId, isAgent: false };
      }
      const [task] = await tx
        .select({ orgId: tasks.orgId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      return task ? { orgId: task.orgId, isAgent: false } : null;
    });
    if (!resolved) return;

    const agentRunId = resolved.isAgent ? input.runId : null;
    const testRunId = resolved.isAgent ? null : input.runId;

    await this.ctx.deps.dbScope.forOrg(resolved.orgId).query((tx) =>
      tx.insert(artifacts).values({
        orgId: resolved.orgId,
        taskId: input.taskId,
        stageId: input.stageId,
        agentRunId,
        testRunId,
        type: input.type,
        name: input.name,
        storageKey: input.storageKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
      }),
    );
  }

  async onWorkerComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(runId)) return;

    // 1. Determine whether this runId belongs to agentRuns or testRuns and claim atomically.
    const claimed = await this.ctx.deps.dbScope.system().transaction(async (tx) => {
      const now = new Date();
      const [existingAgent] = await tx
        .select()
        .from(agentRuns)
        .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
        .for("update")
        .limit(1);

      if (existingAgent) {
        const inputTokens = Math.max(existingAgent.inputTokens, payload.usage?.inputTokens ?? 0);
        const outputTokens = Math.max(existingAgent.outputTokens, payload.usage?.outputTokens ?? 0);
        const reasoningTokens = Math.max(existingAgent.reasoningTokens, payload.usage?.reasoningTokens ?? 0);
        const cacheReadTokens = Math.max(existingAgent.cacheReadTokens, payload.usage?.cacheReadTokens ?? 0);
        const cacheWriteTokens = Math.max(existingAgent.cacheWriteTokens, payload.usage?.cacheWriteTokens ?? 0);

        const maxInput = Math.max(inputTokens, existingAgent.proxyInputTokens);
        const maxOutput = Math.max(outputTokens, existingAgent.proxyOutputTokens);
        const maxReasoning = Math.max(reasoningTokens, existingAgent.proxyReasoningTokens);
        const maxCacheRead = Math.max(cacheReadTokens, existingAgent.proxyCacheReadTokens);
        const maxCacheWrite = Math.max(cacheWriteTokens, existingAgent.proxyCacheWriteTokens);

        const pricingTier = classifyPricingTier(existingAgent.model);
        const pricing = getCachedModelPricing(existingAgent.model);
        const computedCost = computeCostUsd(
          {
            inputTokens: maxInput,
            outputTokens: maxOutput,
            reasoningTokens: maxReasoning,
            cacheReadTokens: maxCacheRead,
            cacheWriteTokens: maxCacheWrite,
          },
          pricing,
          pricingTier,
        );
        const costUsd =
          pricingTier === "free"
            ? 0
            : pricingTier === "go"
              ? null
              : (computedCost ?? payload.usage?.costUsd ?? existingAgent.costUsd ?? null);

        const extraPausedMs =
          existingAgent.status === "PAUSED" && existingAgent.pausedAt
            ? Math.max(0, now.getTime() - existingAgent.pausedAt.getTime())
            : 0;

        const [agentClaimed] = await tx
          .update(agentRuns)
          .set({
            status: payload.status,
            controlState: payload.status === "CANCELLED" ? "CANCEL_REQUESTED" : "RUNNING",
            pausedAt: null,
            totalPausedMs: existingAgent.totalPausedMs + extraPausedMs,
            completedAt: now,
            exitCode: payload.exitCode,
            error: payload.error,
            opencodeSessionId: payload.opencodeSessionId ?? undefined,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cacheReadTokens,
            cacheWriteTokens,
            costUsd,
            pricingTier,
          })
          .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .returning();

        if (agentClaimed) {
          await tx
            .update(agentRunCommands)
            .set({ status: "SUPERSEDED" })
            .where(and(eq(agentRunCommands.agentRunId, runId), inArray(agentRunCommands.status, ["PENDING", "ACKED"])));

          let createdReview: ReviewRow | null = null;
          if (agentClaimed.agent === "REVIEWER" && payload.status === "COMPLETED") {
            const reviewOut = payload.review ?? {
              verdict: "REJECT" as Verdict,
              findings: [{ severity: "CRITICAL" as const, message: "Reviewer completed without structured review output" }],
            };
            const [revRow] = await tx
              .insert(reviews)
              .values({
                orgId: agentClaimed.orgId,
                taskId: agentClaimed.taskId,
                stageId: agentClaimed.stageId,
                stageVisit: agentClaimed.stageVisit,
                agentRunId: agentClaimed.id,
                reviewerId: agentClaimed.reviewerId ?? "reviewer",
                verdict: reviewOut.verdict,
                findings: reviewOut.findings,
              })
              .returning();
            createdReview = revRow ?? null;
          }
          return { kind: "agent" as const, row: agentClaimed, createdReview };
        }
      }

      const [testClaimed] = await tx
        .update(testRuns)
        .set({
          status: payload.status,
          completedAt: now,
          exitCode: payload.exitCode,
          passed: payload.testSummary?.passed ?? null,
          failed: payload.testSummary?.failed ?? null,
          skipped: payload.testSummary?.skipped ?? null,
          durationMs: payload.durationMs ?? null,
          summaryMarkdown: payload.testSummary?.summaryMarkdown ?? null,
          error: payload.error,
          coverageChecked: payload.testSummary?.coverageChecked ?? false,
          generatedSpecPath: payload.testSummary?.generatedSpecPath ?? null,
        })
        .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
        .returning();

      if (testClaimed) {
        return { kind: "test" as const, row: testClaimed };
      }
      return null;
    });

    const specProjectId = this.ctx.state.activeRunSpecs.get(runId)?.projectId;
    this.ctx.state.missingOrExitedSince.delete(runId);
    this.ctx.state.activeRunSpecs.delete(runId);
    this.ctx.state.runOrgIds.delete(runId);

    if (!claimed) {
      // Run was already settled (duplicate callback, reconciler, or CANCELLED by stop).
      // Flush any buffered logs safely if present, without modifying run status or advancing the task.
      if (this.ctx.state.logBuffers.has(runId)) {
        const cancelled = await this.ctx.deps.dbScope.system().query(async (tx) => {
          const [cancelledAgent] = await tx
            .select({ orgId: agentRuns.orgId, taskId: agentRuns.taskId, stageId: agentRuns.stageId })
            .from(agentRuns)
            .where(eq(agentRuns.id, runId))
            .limit(1);
          if (cancelledAgent) return { ...cancelledAgent, isAgent: true };
          const [cancelledTest] = await tx
            .select({ orgId: testRuns.orgId, taskId: testRuns.taskId, stageId: testRuns.stageId })
            .from(testRuns)
            .where(eq(testRuns.id, runId))
            .limit(1);
          return cancelledTest ? { ...cancelledTest, isAgent: false } : null;
        });
        if (cancelled) {
          await this.ctx.peers.cleanup.flushLogBufferArtifact(
            cancelled.orgId,
            cancelled.taskId,
            cancelled.stageId,
            runId,
            cancelled.isAgent,
          ).catch(() => undefined);
        } else {
          this.ctx.state.logBuffers.delete(runId);
        }
      }
      return;
    }

    const orgId = claimed.row.orgId;
    const taskId = claimed.row.taskId;
    const execRef = claimed.row.executionRef;
    if (claimed.row.sandboxId) {
      await this.ctx.sandboxManager.onRunCompleted(claimed.row.sandboxId, runId).catch(() => undefined);
    } else if (execRef) {
      const existingStop = this.ctx.state.pendingStopTimers.get(execRef);
      if (existingStop) {
        clearTimeout(existingStop.timer);
      }
      const stopTimer = setTimeout(() => {
        this.ctx.state.pendingStopTimers.delete(execRef);
        void this.ctx.peers.cleanup.stopExecutionTracked(taskId, execRef);
      }, 1500);
      stopTimer.unref?.();
      this.ctx.state.pendingStopTimers.set(execRef, { taskId, timer: stopTimer });
    }

    await this.ctx.peers.cleanup.flushLogBufferArtifact(
      orgId,
      taskId,
      claimed.row.stageId,
      runId,
      claimed.kind === "agent",
    ).catch(() => undefined);

    if (claimed.kind === "agent") {
      const reconciled = reconcileAgentRunUsage(claimed.row);
      if (
        reconciled.inputTokens > 0 ||
        reconciled.outputTokens > 0 ||
        reconciled.reasoningTokens > 0 ||
        reconciled.cacheReadTokens > 0 ||
        reconciled.cacheWriteTokens > 0 ||
        reconciled.costUsd !== null
      ) {
        this.ctx.deps.bus.usage(
          taskId,
          runId,
          reconciled,
          specProjectId ? { orgId, projectId: specProjectId } : { orgId },
        );
      }
    }

    await this.ctx.withTaskChain(taskId, async () => {
      const task = await this.ctx.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
            .limit(1)
            .then((r) => r[0]),
        );
      if (!task || task.status === "FAILED" || task.status === "COMPLETED") {
        return;
      }
      if (task.stageId !== claimed.row.stageId || task.stageVisit !== claimed.row.stageVisit) {
        return;
      }

      // The run is already claimed as settled, so nothing will call back for it again: any throw from
      // here on must fail the Task, or it would sit RUNNING with nothing driving it.
      try {
        const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
        const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
        const stage = config.pipeline.find((s) => s.id === task.stageId);
        if (!stage) {
          await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
            failTask(
              task.id,
              `Stage "${task.stageId}" missing from configSnapshot`,
              tx,
              this.ctx.deps.bus,
              { stageId: task.stageId, stageVisit: task.stageVisit },
            ),
          );
          return;
        }

        if (claimed.kind === "agent") {
          await this.handleAgentRunCompleted(task, runtime, config, stage, claimed.row, payload, claimed.createdReview);
        } else {
          await this.handleTestRunCompleted(task, runtime, config, stage, claimed.row, payload);
        }
      } catch (err) {
        console.error(`[workflow] handling completed run ${runId} for task ${task.id} failed:`, err);
        await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
          failTask(
            task.id,
            `Failed to process the result of the ${claimed.kind === "agent" ? claimed.row.agent : "test"} run: ${errorMessage(err)}. Retry to run the stage again.`,
            tx,
            this.ctx.deps.bus,
            { stageId: task.stageId, stageVisit: task.stageVisit },
          ),
        );
      }
    });
  }

  private async handleAgentRunCompleted(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    run: AgentRunRow,
    payload: WorkerCompletePayload,
    createdReview: ReviewRow | null,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const runKind = RunKindSchema.parse(run.agent);

    if (runKind === "REVIEWER") {
      await this.ctx.deps.bus.emit(
        task.id,
        payload.status === "COMPLETED" ? "AGENT_RUN_COMPLETED" : "AGENT_RUN_FAILED",
        {
          agentRunId: run.id,
          agent: runKind,
          reviewerId: run.reviewerId,
          status: payload.status,
        },
        scope,
      );

      if (createdReview) {
        await this.ctx.deps.bus.emit(
          task.id,
          "REVIEW_COMPLETED",
          {
            reviewId: createdReview.id,
            reviewerId: createdReview.reviewerId,
            verdict: createdReview.verdict,
            findingCount: createdReview.findings.length,
          },
          scope,
        );
      }

      await this.ctx.peers.agentReviewStage.evaluateAgentReviewSettlement(task, config, stage);
      return;
    }

    if (payload.status !== "COMPLETED") {
      await this.ctx.deps.bus.emit(
        task.id,
        "AGENT_RUN_FAILED",
        { agentRunId: run.id, agent: runKind, status: payload.status, error: payload.error },
        scope,
      );
      await orgDb.query((tx) =>
        failTask(
          task.id,
          payload.error ?? `${runKind} ${payload.status}`,
          tx,
          this.ctx.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        ),
      );
      return;
    }

    await this.ctx.deps.bus.emit(
      task.id,
      "AGENT_RUN_COMPLETED",
      {
        agentRunId: run.id,
        agent: runKind,
        status: payload.status,
        ...(runKind === "DEVELOPER"
          ? {
              commitSha: payload.commitSha ?? null,
              commandResults: payload.commandResults.map((c) => ({
                name: c.name,
                command: c.command,
                passed: c.passed,
                exitCode: c.exitCode,
                durationMs: c.durationMs,
                optional: c.optional ?? false,
              })),
            }
          : {}),
      },
      scope,
    );

    await notifyAgentRunCompleted(this.ctx.peers.stageHandlers, { task, runtime, config, stage, run, runKind, payload });
  }

  private async handleTestRunCompleted(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    run: TestRunRow,
    payload: WorkerCompletePayload,
  ): Promise<void> {
    const passed = payload.status === "COMPLETED" && (payload.exitCode ?? 1) === 0;
    await notifyTestRunCompleted(this.ctx.peers.stageHandlers, { task, runtime, config, stage, run, payload, passed });
  }

  async recordProxyUsage(runId: string, delta: ProxyUsageDelta): Promise<void> {
    if (!isUuid(runId)) return;
    if (
      delta.inputTokens === 0 &&
      delta.outputTokens === 0 &&
      delta.reasoningTokens === 0 &&
      delta.cacheReadTokens === 0 &&
      delta.cacheWriteTokens === 0
    ) {
      return;
    }

    const [updated] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .update(agentRuns)
        .set({
          proxyInputTokens: sql`${agentRuns.proxyInputTokens} + ${delta.inputTokens}`,
          proxyOutputTokens: sql`${agentRuns.proxyOutputTokens} + ${delta.outputTokens}`,
          proxyReasoningTokens: sql`${agentRuns.proxyReasoningTokens} + ${delta.reasoningTokens}`,
          proxyCacheReadTokens: sql`${agentRuns.proxyCacheReadTokens} + ${delta.cacheReadTokens}`,
          proxyCacheWriteTokens: sql`${agentRuns.proxyCacheWriteTokens} + ${delta.cacheWriteTokens}`,
        })
        .where(eq(agentRuns.id, runId))
        .returning(),
    );

    if (!updated) return;
    const usage: TokenUsage = reconcileAgentRunUsage(updated);
    const orgDb = this.ctx.deps.dbScope.forOrg(updated.orgId);
    if (usage.costUsd !== updated.costUsd || usage.pricingTier !== updated.pricingTier) {
      await orgDb.query((tx) =>
        tx
          .update(agentRuns)
          .set({ costUsd: usage.costUsd, pricingTier: usage.pricingTier })
          .where(
            and(
              eq(agentRuns.id, runId),
              lte(agentRuns.proxyInputTokens, updated.proxyInputTokens),
              lte(agentRuns.proxyOutputTokens, updated.proxyOutputTokens),
            ),
          ),
      );
    }
    let projectId = this.ctx.state.activeRunSpecs.get(runId)?.projectId;
    if (!projectId) {
      const [taskRow] = await orgDb.query((tx) =>
        tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.orgId, updated.orgId), eq(tasks.id, updated.taskId)))
          .limit(1),
      );
      projectId = taskRow?.projectId;
    }
    this.ctx.deps.bus.usage(
      updated.taskId,
      updated.id,
      usage,
      projectId ? { orgId: updated.orgId, projectId } : { orgId: updated.orgId },
    );
  }
}

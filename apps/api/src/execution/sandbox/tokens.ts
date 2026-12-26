import { and, eq, inArray } from "drizzle-orm";
import { RunKindSchema, StageKindSchema } from "@sdlc-ai/shared";
import { agentRuns, taskPreviews, tasks, testRuns } from "../../db/schema.js";
import { isUuid, parseSnapshotConfig } from "../../pipeline/tasks.js";
import { mintRunTokenForStage, signSandboxToken } from "../run-tokens.js";
import type { SandboxContext } from "./context.js";
import { isActiveSandbox, type SandboxStore } from "./store.js";

/** Re-issues sandbox and run tokens, only for active sandboxes and runs still attached to them. */
export class SandboxTokens {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
  ) {}

  async refreshSandboxToken(sandboxId: string): Promise<{ token: string; expiresAt: string } | null> {
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return null;
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.ctx.settings.tokenTtlSec;
    const token = signSandboxToken(
      {
        orgId: row.orgId,
        sandboxId: row.id,
        taskId: row.taskId,
        projectId: row.projectId,
        iat,
        exp,
      },
      this.ctx.deps.runTokenSecret,
    );
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  async refreshRunToken(sandboxId: string, runId: string): Promise<{ token: string; expiresAt: string } | null> {
    const sandbox = await this.store.getSandbox(sandboxId);
    if (!sandbox || !isActiveSandbox(sandbox)) {
      return null;
    }
    if (!isUuid(runId)) return null;

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.ctx.settings.tokenTtlSec;
    const orgId = sandbox.orgId;

    const { agentRun, testRun, previewRow, task } = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [foundAgent] = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, orgId),
            eq(agentRuns.id, runId),
            eq(agentRuns.sandboxId, sandboxId),
            inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
          ),
        )
        .limit(1);
      if (foundAgent) {
        const [foundTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, foundAgent.taskId)))
          .limit(1);
        return { agentRun: foundAgent, testRun: null, previewRow: null, task: foundTask ?? null };
      }

      const [foundTest] = await tx
        .select()
        .from(testRuns)
        .where(
          and(
            eq(testRuns.orgId, orgId),
            eq(testRuns.id, runId),
            eq(testRuns.sandboxId, sandboxId),
            inArray(testRuns.status, ["QUEUED", "RUNNING"]),
          ),
        )
        .limit(1);
      if (foundTest) {
        const [foundTask] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, foundTest.taskId)))
          .limit(1);
        return { agentRun: null, testRun: foundTest, previewRow: null, task: foundTask ?? null };
      }

      const [foundPreview] = await tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, runId),
            eq(taskPreviews.sandboxId, sandboxId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .limit(1);
      return { agentRun: null, testRun: null, previewRow: foundPreview ?? null, task: null };
    });

    if (agentRun) {
      if (!task) return null;
      const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === agentRun.stageId);
      if (!stage) return null;

      const stageKind = StageKindSchema.parse(stage.kind);
      const runKind = RunKindSchema.parse(agentRun.agent);
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: agentRun.id,
          taskId: task.id,
          projectId: task.projectId,
          stageId: stage.id,
          stageKind,
          runKind,
          allowedBranch: task.branchName,
          iat,
          exp,
        },
        this.ctx.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    if (testRun) {
      if (!task) return null;
      const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === testRun.stageId);
      if (!stage) return null;

      const stageKind = StageKindSchema.parse(stage.kind);
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: testRun.id,
          taskId: task.id,
          projectId: task.projectId,
          stageId: stage.id,
          stageKind,
          runKind: stageKind === "VERIFY_COMPONENT" ? "VERIFY" : "COMMAND_GATE",
          allowedBranch: task.branchName,
          iat,
          exp,
        },
        this.ctx.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    if (previewRow) {
      const token = mintRunTokenForStage(
        {
          orgId,
          runId: previewRow.id,
          taskId: previewRow.taskId ?? previewRow.id,
          projectId: previewRow.projectId,
          stageId: "preview",
          stageKind: "HUMAN_REVIEW",
          runKind: "PREVIEW",
          allowedBranch: previewRow.branchName,
          iat,
          exp,
        },
        this.ctx.deps.runTokenSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    }

    return null;
  }
}

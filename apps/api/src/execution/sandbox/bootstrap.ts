import { and, eq, inArray } from "drizzle-orm";
import {
  SandboxBootstrapSpecSchema,
  type ProjectConfigV3,
  type RunSpec,
  type SandboxBootstrapSpec,
} from "@sdlc-ai/shared";
import { agentRuns, tasks, testRuns } from "../../db/schema.js";
import { parseSnapshotConfig } from "../../pipeline/tasks.js";
import { buildSandboxSidecarSecrets, mergeLiveAgentBootstrapConfig } from "./config.js";
import type { SandboxContext } from "./context.js";
import { isActiveSandbox, type SandboxStore } from "./store.js";

/** Builds what a running sandbox daemon asks the control plane for: its bootstrap spec and MCP context. */
export class SandboxBootstrap {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
  ) {}

  async resolveSandboxMcpContext(
    sandboxId: string,
  ): Promise<{ projectId: string; config: ProjectConfigV3; activeRunSpecs: RunSpec[] } | null> {
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return null;
    }

    const { task, activeAgents, activeTests } = await this.ctx.deps.dbScope.forOrg(row.orgId).query(async (tx) => {
      const [foundTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, row.orgId), eq(tasks.id, row.taskId)))
        .limit(1);
      if (!foundTask) {
        return { task: null, activeAgents: [] as Array<{ id: string }>, activeTests: [] as Array<{ id: string }> };
      }
      const [agents, tests] = await Promise.all([
        tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, row.orgId),
              eq(agentRuns.sandboxId, sandboxId),
              inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
            ),
          ),
        tx
          .select({ id: testRuns.id })
          .from(testRuns)
          .where(
            and(
              eq(testRuns.orgId, row.orgId),
              eq(testRuns.sandboxId, sandboxId),
              inArray(testRuns.status, ["QUEUED", "RUNNING"]),
            ),
          ),
      ]);
      return { task: foundTask, activeAgents: agents, activeTests: tests };
    });
    if (!task) return null;

    const runtime = await this.ctx.deps.registry.forProject(row.orgId, task.projectId);
    const config = mergeLiveAgentBootstrapConfig(parseSnapshotConfig(task.configSnapshot) ?? runtime.config, runtime);

    const runIds = [...activeAgents.map((r) => r.id), ...activeTests.map((r) => r.id)];
    const resolvedSpecs = await Promise.all(runIds.map((id) => this.ctx.deps.getRunSpec(id).catch(() => null)));
    const activeRunSpecs = resolvedSpecs.filter((s): s is RunSpec => s !== null);

    return {
      projectId: row.projectId,
      config,
      activeRunSpecs,
    };
  }

  async getBootstrapSpec(sandboxId: string): Promise<SandboxBootstrapSpec | null> {
    const row = await this.store.getSandbox(sandboxId);
    if (!row || !isActiveSandbox(row)) {
      return null;
    }

    const [task] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
      tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, row.orgId), eq(tasks.id, row.taskId)))
        .limit(1),
    );
    if (!task) return null;

    const runtime = await this.ctx.deps.registry.forProject(row.orgId, task.projectId);
    const config = mergeLiveAgentBootstrapConfig(parseSnapshotConfig(task.configSnapshot) ?? runtime.config, runtime);
    const sidecarSecrets = buildSandboxSidecarSecrets(config, runtime.secrets);
    const base = this.ctx.controlPlaneBaseUrl;
    const owner = runtime.primaryRepo.owner;
    const repo = runtime.primaryRepo.repo;

    return SandboxBootstrapSpecSchema.parse({
      sandboxId: row.id,
      taskId: row.taskId,
      projectId: row.projectId,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.primaryRepo.defaultBranch,
        ...(task.branchName ? { branchName: task.branchName } : {}),
        ...(row.workspaceHeadSha ? { headSha: row.workspaceHeadSha } : {}),
      },
      config,
      sidecarSecrets,
      gitProxyUrl: `${base}/internal/proxy/git/${row.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      mcpProxyUrl: `${base}/internal/proxy/mcp`,
      streamUrl: `${base}/internal/sandboxes/${row.id}/stream`,
      readyUrl: `${base}/internal/sandboxes/${row.id}/ready`,
      heartbeatUrl: `${base}/internal/sandboxes/${row.id}/heartbeat`,
      tokenRefreshUrl: `${base}/internal/sandboxes/${row.id}/token/refresh`,
      runTokenRefreshUrlTemplate: `${base}/internal/sandboxes/${row.id}/runs/{runId}/token/refresh`,
      idleTimeoutSec: row.idleTimeoutSec,
    });
  }
}

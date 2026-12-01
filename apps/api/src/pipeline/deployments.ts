import { and, eq } from "drizzle-orm";
import { DeployProviderSchema } from "@sdlc-ai/shared";
import { deployments, type DeploymentRow, type TaskRow } from "../db/schema.js";
import { errorMessage } from "../errors.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { Deps } from "./deps.js";
import { parseSnapshotConfig } from "./tasks.js";

const MIN_POLL_INTERVAL_MS = 3_000;

export const isTerminalDeployment = (d: DeploymentRow): boolean =>
  d.status === "LIVE" || d.status === "FAILED" || d.status === "TIMED_OUT";

export async function pollDeploymentsForStage(
  deps: Deps,
  task: TaskRow,
  runtime?: ProjectRuntime,
  options?: { ignorePollInterval?: boolean },
): Promise<DeploymentRow[]> {
  const rows = await deps.db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.taskId, task.id),
        eq(deployments.stageId, task.stageId),
        eq(deployments.stageVisit, task.stageVisit),
      ),
    );

  const pending = rows.filter((d) => !isTerminalDeployment(d));
  if (pending.length === 0) return rows;

  const rt = runtime ?? (await deps.registry.forProject(task.projectId));
  const config = parseSnapshotConfig(task.configSnapshot) ?? rt.config;
  const now = new Date();

  for (const d of pending) {
    if (
      !options?.ignorePollInterval &&
      d.lastPolledAt &&
      now.getTime() - d.lastPolledAt.getTime() < MIN_POLL_INTERVAL_MS
    ) {
      continue;
    }

    const targetConfig = config.deployTargets.find((t) => t.id === d.targetId);
    const provider = rt.deployProvidersByTargetId.get(d.targetId);

    if (!targetConfig || !provider) {
      const error = `Deploy target "${d.targetId}" (${d.provider}) is not configured`;
      await deps.db
        .update(deployments)
        .set({ status: "FAILED", error, lastPolledAt: now })
        .where(eq(deployments.id, d.id));
      await deps.bus.emit(
        task.id,
        "DEPLOYMENT_UPDATED",
        {
          deploymentId: d.id,
          targetId: d.targetId,
          provider: DeployProviderSchema.parse(d.provider),
          from: d.status,
          to: "FAILED",
          error,
        },
        task.projectId,
      );
      continue;
    }

    try {
      const result = await provider.triggerOrPoll(targetConfig, d.commitSha, {
        owner: rt.project.owner,
        repo: rt.project.repo,
        secrets: rt.secrets,
      });

      const nextUrl = result.url ?? d.url;
      const [updated] = await deps.db
        .update(deployments)
        .set({
          status: result.status,
          url: nextUrl,
          providerRef: result.providerRef ?? d.providerRef,
          error: result.error ?? null,
          lastPolledAt: now,
        })
        .where(and(eq(deployments.id, d.id), eq(deployments.status, d.status)))
        .returning();

      if (updated && result.status !== d.status) {
        await deps.bus.emit(
          task.id,
          "DEPLOYMENT_UPDATED",
          {
            deploymentId: d.id,
            targetId: d.targetId,
            provider: targetConfig.provider,
            from: d.status,
            to: result.status,
            url: nextUrl,
          },
          task.projectId,
        );
      }
    } catch (err) {
      await deps.db
        .update(deployments)
        .set({ error: errorMessage(err), lastPolledAt: now })
        .where(eq(deployments.id, d.id));
    }
  }

  return deps.db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.taskId, task.id),
        eq(deployments.stageId, task.stageId),
        eq(deployments.stageVisit, task.stageVisit),
      ),
    );
}

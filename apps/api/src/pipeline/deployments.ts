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
  orgId: string,
  task: TaskRow,
  runtime?: ProjectRuntime,
  options?: { ignorePollInterval?: boolean },
): Promise<DeploymentRow[]> {
  const rows = await deps.dbScope.forOrg(orgId).query((tx) =>
    tx
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.orgId, orgId),
          eq(deployments.taskId, task.id),
          eq(deployments.stageId, task.stageId),
          eq(deployments.stageVisit, task.stageVisit),
        ),
      ),
  );

  const pending = rows.filter((d) => !isTerminalDeployment(d));
  if (pending.length === 0) return rows;

  const rt = runtime ?? (await deps.registry.forProject(orgId, task.projectId));
  const config = parseSnapshotConfig(task.configSnapshot) ?? rt.config;
  // A failing token mint must not abort the poll: the caller's failed / timed-out checks run on the
  // rows returned here, and providers that need no GitHub token keep working.
  let vcsToken: string | undefined;
  let vcsTokenError: string | null = null;
  try {
    vcsToken = await rt.resolveVcsToken();
  } catch (err) {
    vcsTokenError = errorMessage(err);
  }
  const now = new Date();
  const eventScope = { orgId, projectId: task.projectId };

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
      await deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(deployments)
          .set({ status: "FAILED", error, lastPolledAt: now })
          .where(and(eq(deployments.orgId, orgId), eq(deployments.id, d.id))),
      );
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
        eventScope,
      );
      continue;
    }

    try {
      const result = await provider.triggerOrPoll(targetConfig, d.commitSha, {
        owner: rt.primaryRepo.owner,
        repo: rt.primaryRepo.repo,
        secrets: rt.secrets,
        vcsToken,
      });

      const nextUrl = result.url ?? d.url;
      const [updated] = await deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(deployments)
          .set({
            status: result.status,
            url: nextUrl,
            providerRef: result.providerRef ?? d.providerRef,
            error: result.error ?? null,
            lastPolledAt: now,
          })
          .where(and(eq(deployments.orgId, orgId), eq(deployments.id, d.id), eq(deployments.status, d.status)))
          .returning(),
      );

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
          eventScope,
        );
      }
    } catch (err) {
      const error = vcsTokenError
        ? `${errorMessage(err)} (GitHub token unavailable: ${vcsTokenError})`
        : errorMessage(err);
      await deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(deployments)
          .set({ error, lastPolledAt: now })
          .where(and(eq(deployments.orgId, orgId), eq(deployments.id, d.id))),
      );
    }
  }

  return deps.dbScope.forOrg(orgId).query((tx) =>
    tx
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.orgId, orgId),
          eq(deployments.taskId, task.id),
          eq(deployments.stageId, task.stageId),
          eq(deployments.stageVisit, task.stageVisit),
        ),
      ),
  );
}

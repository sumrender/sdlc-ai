import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { PREVIEW_BRIDGE_PORT, type ProjectConfigV3 } from "@sdlc-ai/shared";
import { toRepoSnapshot } from "../../db/repos.js";
import { organizations, taskSandboxes, type TaskRow, type TaskSandboxRow } from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import { acquireTaskLock, parseRepoSnapshot } from "../../pipeline/tasks.js";
import { signSandboxToken } from "../run-tokens.js";
import { buildSandboxSidecarSecrets, computeSandboxConfigHash, mergeLiveAgentBootstrapConfig } from "./config.js";
import type { SandboxContext } from "./context.js";
import type { SandboxStopper } from "./stopper.js";
import { SANDBOX_ACTIVE_STATUSES, type SandboxStore } from "./store.js";

interface InsertedSandbox {
  inserted: TaskSandboxRow;
  efsAccessPointId: string | undefined;
  superseded: Array<Pick<TaskSandboxRow, "id" | "executionRef">>;
}

interface LaunchSandboxInput {
  inserted: TaskSandboxRow;
  efsAccessPointId: string | undefined;
  task: TaskRow;
  runtime: ProjectRuntime;
  config: ProjectConfigV3;
  sidecarSecrets: Record<string, string>;
}

/** Provisions the one sandbox a Task may have, serialised per Task. */
export class SandboxProvisioner {
  constructor(
    private readonly ctx: SandboxContext,
    private readonly store: SandboxStore,
    private readonly stopper: SandboxStopper,
  ) {}

  private withEnsureChain(taskId: string, fn: () => Promise<TaskSandboxRow>): Promise<TaskSandboxRow> {
    // Chain after the previous ensure for this task, whatever its outcome; only ordering matters here.
    const prev: Promise<unknown> = this.ctx.state.ensureChains.get(taskId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    );
    this.ctx.state.ensureChains.set(taskId, run);
    void cleanup.finally(() => {
      if (this.ctx.state.ensureChains.get(taskId) === run) {
        this.ctx.state.ensureChains.delete(taskId);
      }
    });
    return run;
  }

  /**
   * Returns a healthy active/idle/starting sandbox for `task`, reusing the existing
   * container if its execution is still RUNNING and configHash matches, or replacing it.
   */
  ensureSandbox(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    headSha?: string | null,
  ): Promise<TaskSandboxRow> {
    const orgId = runtime.project.orgId;

    return this.withEnsureChain(task.id, async () => {
      const effectiveConfig = mergeLiveAgentBootstrapConfig(config, runtime);
      const sidecarSecrets = buildSandboxSidecarSecrets(effectiveConfig, runtime.secrets);
      const configHash = computeSandboxConfigHash(
        effectiveConfig,
        runtime.primaryRepo,
        sidecarSecrets,
        parseRepoSnapshot(task.repoSnapshot) ?? toRepoSnapshot(runtime.repos),
      );
      const existing = await this.store.getActiveSandboxForTask(orgId, task.id);
      if (existing) {
        const reused = await this.reuseOrStop(existing, configHash);
        if (reused) return reused;
      }

      const { inserted, efsAccessPointId, superseded } = await this.insertSandbox(orgId, task, configHash, headSha ?? null);
      await this.retireSuperseded(superseded);
      return this.launchSandbox({ inserted, efsAccessPointId, task, runtime, config, sidecarSecrets });
    });
  }

  /** Returns `existing` when it is still usable for `configHash`; otherwise stops it and returns null. */
  private async reuseOrStop(existing: TaskSandboxRow, configHash: string): Promise<TaskSandboxRow | null> {
    const orgId = existing.orgId;
    if (existing.configHash === configHash && existing.executionRef) {
      const inspected = await this.ctx.inspectExecution(existing.executionRef, this.ctx.settings.inspectAttempts);
      if (!inspected.ok) {
        // Unknown state is not "gone": keep the warm sandbox. If it really died, the reconciler
        // fails it once inspect answers again and the pipeline reconciler settles its runs.
        console.warn(
          `[sandbox-manager] inspect failed for sandbox ${existing.id}; reusing it:`,
          errorMessage(inspected.error),
        );
      }
      if (!inspected.ok || inspected.status.state === "RUNNING") {
        const [touched] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
          tx
            .update(taskSandboxes)
            .set({ lastActivityAt: new Date() })
            .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, existing.id)))
            .returning(),
        );
        return touched ?? existing;
      }
      await this.stopper.stopSandboxRow(existing, `Sandbox exited (${inspected.status.state})`, false, true);
    } else {
      const reason = existing.configHash !== configHash ? "Runtime config changed" : "Missing execution ref";
      await this.stopper.stopSandboxRow(existing, reason, existing.configHash !== configHash, !existing.executionRef);
    }
    return null;
  }

  /** Supersedes any active row for the Task and inserts the new STARTING one, atomically under the Task lock. */
  private async insertSandbox(
    orgId: string,
    task: TaskRow,
    configHash: string,
    headSha: string | null,
  ): Promise<InsertedSandbox> {
    const now = new Date();
    return this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const supersededRows = await tx
        .update(taskSandboxes)
        .set({ status: "STOPPED", stoppedAt: now })
        .where(
          and(
            eq(taskSandboxes.orgId, orgId),
            eq(taskSandboxes.taskId, task.id),
            inArray(taskSandboxes.status, [...SANDBOX_ACTIVE_STATUSES]),
          ),
        )
        .returning({ id: taskSandboxes.id, executionRef: taskSandboxes.executionRef });

      const [orgRow] = await tx
        .select({ efsAccessPointId: organizations.efsAccessPointId })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);

      const [row] = await tx
        .insert(taskSandboxes)
        .values({
          id: randomUUID(),
          orgId,
          taskId: task.id,
          projectId: task.projectId,
          status: "STARTING",
          configHash,
          workspaceHeadSha: headSha,
          idleTimeoutSec: this.ctx.settings.idleTimeoutSec,
          lastActivityAt: now,
          startedAt: now,
        })
        .returning();
      return {
        inserted: row!,
        efsAccessPointId: orgRow?.efsAccessPointId ?? undefined,
        superseded: supersededRows,
      };
    });
  }

  /**
   * A sandbox that became active between the reuse check and the lock is superseded by the insert:
   * drop its in-memory state and stop its execution so it cannot linger untracked.
   */
  private async retireSuperseded(superseded: InsertedSandbox["superseded"]): Promise<void> {
    for (const old of superseded) {
      this.ctx.forgetSandboxState(old.id);
      this.ctx.closeStream(old.id);
      if (old.executionRef) {
        await this.ctx.deps.executionPlane.stop(old.executionRef).catch((err) => {
          console.warn(`[sandbox-manager] Failed stopping superseded sandbox ${old.id}:`, errorMessage(err));
        });
      }
    }
  }

  /** Launches the execution for an inserted row, recording its ref, or marks the row FAILED and rethrows. */
  private async launchSandbox(input: LaunchSandboxInput): Promise<TaskSandboxRow> {
    const { inserted, efsAccessPointId, task, runtime, config, sidecarSecrets } = input;
    const { id: sandboxId, orgId } = inserted;
    const eventScope = { orgId, projectId: task.projectId };
    const base = this.ctx.controlPlaneBaseUrl;
    const sandboxSpecUrl = `${base}/internal/sandboxes/${sandboxId}/spec`;
    const sandboxToken = signSandboxToken(
      { orgId, sandboxId, taskId: task.id, projectId: task.projectId, ttlSec: this.ctx.settings.tokenTtlSec },
      this.ctx.deps.runTokenSecret,
    );

    try {
      const handle = await this.ctx.deps.executionPlane.launch({
        orgId,
        ...(efsAccessPointId ? { efsAccessPointId } : {}),
        runId: sandboxId,
        taskId: task.id,
        projectId: task.projectId,
        projectSlug: runtime.project.slug,
        stageId: "sandbox",
        stageKind: "DEVELOPMENT",
        image: config.runtime.image,
        resources: config.runtime.resources,
        sidecars: config.runtime.sidecars,
        env: config.runtime.env,
        resolvedSecrets: sidecarSecrets,
        runSpecUrl: sandboxSpecUrl,
        runToken: sandboxToken,
        ...(config.preview?.enabled ? { publishPort: PREVIEW_BRIDGE_PORT } : {}),
        sandbox: {
          sandboxId,
          sandboxSpecUrl,
          sandboxToken,
        },
      });

      const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ executionRef: handle.executionRef, lastActivityAt: new Date() })
          .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, sandboxId)))
          .returning(),
      );

      await this.ctx.deps.bus.emit(
        task.id,
        "SANDBOX_STARTED",
        {
          sandboxId,
          executionRef: handle.executionRef,
          image: config.runtime.image,
          idleTimeoutSec: this.ctx.settings.idleTimeoutSec,
        },
        eventScope,
      );

      return updated ?? inserted;
    } catch (err) {
      const msg = errorMessage(err);
      this.ctx.forgetSandboxState(sandboxId);
      await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(taskSandboxes)
          .set({ status: "FAILED", stoppedAt: new Date(), error: `Sandbox launch failed: ${msg}` })
          .where(and(eq(taskSandboxes.orgId, orgId), eq(taskSandboxes.id, sandboxId))),
      );
      await this.ctx.deps.bus.emit(task.id, "SANDBOX_FAILED", { sandboxId, error: msg }, eventScope);
      throw err;
    }
  }
}

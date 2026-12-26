import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { MAX_CONCURRENT_PREVIEWS_ERROR_CODE, type ProjectConfigV3 } from "@sdlc-ai/shared";
import { isPgUniqueViolation } from "../db/errors.js";
import { organizations, projects, taskPreviews, type TaskPreviewRow, type TaskRow } from "../db/schema.js";
import type { DbTx } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { acquireTaskLock } from "../pipeline/tasks.js";
import type { PreviewContext } from "./context.js";

const SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const PREVIEW_START_LOCK_KEY = 424_243;

function generatePreviewSlug(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (const byte of bytes) {
    out += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
  }
  return out;
}

export type PreviewLaunchTarget =
  | { kind: "task"; task: TaskRow }
  | { kind: "standalone"; commitShaInput?: string; promoteToMain?: boolean };

export interface PreviewAllocationRequest {
  orgId: string;
  projectId: string;
  expose: NonNullable<ProjectConfigV3["preview"]>["expose"];
  branchName: string;
  headSha?: string;
  ttlMinutes: number;
  target: PreviewLaunchTarget;
}

export type PreviewAllocation =
  | { kind: "existing"; row: TaskPreviewRow }
  | { kind: "created"; row: TaskPreviewRow; efsAccessPointId?: string };

export interface PreviewCapacityLimits {
  maxConcurrentPreviews: number;
  maxConcurrentPreviewsPerOrg: number;
}

/** Reserves a STARTING preview row (capacity, unique slug), or finds the active one for the same target. */
export class PreviewAllocator {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly limits: PreviewCapacityLimits,
  ) {}

  /** Runs the allocation transaction, retrying when a concurrent insert wins the slug. */
  async allocate(request: PreviewAllocationRequest): Promise<PreviewAllocation> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.ctx.deps.dbScope.system().transaction((tx) => this.allocateInTx(tx, request));
      } catch (err) {
        if (isPgUniqueViolation(err) && attempt < 2) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(500, "Failed to start preview");
  }

  private async allocateInTx(tx: DbTx, request: PreviewAllocationRequest): Promise<PreviewAllocation> {
    const { orgId, projectId, expose, branchName, headSha, ttlMinutes, target } = request;

    await tx.execute(sql`SELECT pg_advisory_xact_lock(${PREVIEW_START_LOCK_KEY})`);
    if (target.kind === "task") {
      await acquireTaskLock(tx, target.task.id);
    } else {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`project-preview:${projectId}:${branchName}`}))`,
      );
    }

    const existing = await this.findActive(tx, request);
    if (existing) return { kind: "existing", row: existing };

    await this.assertPreviewCapacity(tx, orgId);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
    const slug = await this.allocateSlug(tx);

    const [orgRow] = await tx
      .select({ efsAccessPointId: organizations.efsAccessPointId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);

    const [inserted] = await tx
      .insert(taskPreviews)
      .values({
        orgId,
        taskId: target.kind === "task" ? target.task.id : null,
        projectId,
        slug,
        status: "STARTING",
        branchName,
        commitSha: headSha ?? null,
        targetPort: expose.port,
        exposePath: expose.path,
        rewriteHost: expose.rewriteHost,
        ttlMinutes,
        expiresAt,
        startedAt: now,
      })
      .returning();
    if (!inserted) throw new Error("Preview insert returned no row");

    return { kind: "created", row: inserted, efsAccessPointId: orgRow?.efsAccessPointId ?? undefined };
  }

  private async findActive(tx: DbTx, request: PreviewAllocationRequest): Promise<TaskPreviewRow | undefined> {
    const { orgId, projectId, branchName, target } = request;
    const [existing] = await tx
      .select()
      .from(taskPreviews)
      .where(
        and(
          eq(taskPreviews.orgId, orgId),
          ...(target.kind === "task"
            ? [eq(taskPreviews.taskId, target.task.id)]
            : [
                eq(taskPreviews.projectId, projectId),
                isNull(taskPreviews.taskId),
                eq(taskPreviews.branchName, branchName),
              ]),
          inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
        ),
      )
      .orderBy(desc(taskPreviews.createdAt))
      .limit(1);
    return existing;
  }

  /** Preview slugs share one host namespace with project Main Preview slugs, so both are checked. */
  private async allocateSlug(tx: DbTx): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generatePreviewSlug();
      const [projClash] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.previewSlug, candidate))
        .limit(1);
      if (projClash) continue;
      const [prevClash] = await tx
        .select({ id: taskPreviews.id })
        .from(taskPreviews)
        .where(eq(taskPreviews.slug, candidate))
        .limit(1);
      if (!prevClash) return candidate;
    }
    throw new HttpError(500, "Failed to allocate a unique preview slug.");
  }

  /**
   * Enforces the platform-wide and per-organization preview caps. Must run inside the transaction
   * that holds `PREVIEW_START_LOCK_KEY` so concurrent starts cannot both pass.
   */
  private async assertPreviewCapacity(tx: DbTx, orgId: string): Promise<void> {
    const [countRow] = await tx
      .select({
        total: sql<number>`count(*)::int`,
        org: sql<number>`(count(*) filter (where ${taskPreviews.orgId} = ${orgId}))::int`,
      })
      .from(taskPreviews)
      .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"]));

    if ((countRow?.org ?? 0) >= this.limits.maxConcurrentPreviewsPerOrg) {
      throw new HttpError(
        429,
        `Your organization has reached its limit of ${this.limits.maxConcurrentPreviewsPerOrg} concurrent preview(s). Stop one and retry.`,
        MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
      );
    }
    if ((countRow?.total ?? 0) >= this.limits.maxConcurrentPreviews) {
      throw new HttpError(
        429,
        "Platform preview capacity limit reached. Please retry shortly.",
        MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
      );
    }
  }
}

import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  ProjectConfigV3Schema,
  SecretNameSchema,
  hashProjectConfig,
  slugifyProject,
  type CreateProjectInput,
  type DeleteProjectResult,
  type ProjectConfigV3,
  type SecretMeta,
  type SecretsWriteMap,
  type UpdateProjectInput,
  type UpdateProjectSettingsInput,
} from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../artifacts/store.js";
import type { TenantVault } from "../crypto/vault.js";
import {
  agentRuns,
  githubInstallations,
  organizations,
  projectSecrets,
  projects,
  taskPreviews,
  taskSandboxes,
  tasks,
  testRuns,
  type ProjectRow,
} from "../db/schema.js";
import { syncProjectPrimaryRepo } from "../db/repos.js";
import type { DbExecutor, DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { MAX_DNS_LABEL_LENGTH } from "../preview/tokens.js";
import type { Deps } from "./deps.js";
import { isUuid, requireProject } from "./tasks.js";
import type { WorkflowService } from "./workflow.js";

function extractPgUniqueInfo(err: unknown): { isUnique: boolean; constraint?: string } {
  let current: unknown = err;
  for (let i = 0; i < 5 && current && typeof current === "object"; i += 1) {
    const rec = current as { code?: unknown; constraint?: unknown; constraint_name?: unknown; cause?: unknown };
    if (rec.code === "23505") {
      const constraint =
        typeof rec.constraint === "string"
          ? rec.constraint
          : typeof rec.constraint_name === "string"
            ? rec.constraint_name
            : undefined;
      return { isUnique: true, constraint };
    }
    current = rec.cause;
  }
  return { isUnique: false };
}

function sanitizePreviewSlugBase(orgSlug: string, projectSlug: string, maxLen: number): string {
  const raw = `${orgSlug}-${projectSlug}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const truncated = raw.slice(0, maxLen).replace(/-+$/g, "");
  return truncated || "preview";
}

export async function generateUniquePreviewSlug(
  orgSlug: string,
  projectSlug: string,
  dbScope: DbScope,
): Promise<string> {
  const prefixLen = env.PREVIEW_HOST_PREFIX.trim().length;
  const maxLen = Math.min(55, Math.max(16, MAX_DNS_LABEL_LENGTH - prefixLen));
  const base = sanitizePreviewSlugBase(orgSlug, projectSlug, maxLen);

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate =
      attempt === 0
        ? base
        : `${base.slice(0, maxLen - 7).replace(/-+$/g, "") || "p"}-${randomBytes(3).toString("hex")}`;

    const taken = await dbScope.system().query(async (tx) => {
      const [projRow] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.previewSlug, candidate))
        .limit(1);
      if (projRow) return true;

      const [prevRow] = await tx
        .select({ id: taskPreviews.id })
        .from(taskPreviews)
        .where(eq(taskPreviews.slug, candidate))
        .limit(1);
      return Boolean(prevRow);
    });

    if (!taken) {
      return candidate;
    }
  }

  throw new HttpError(500, "Failed to generate a unique preview slug");
}

async function assertInstallationInOrg(
  tx: DbExecutor,
  orgId: string,
  installationId: string,
): Promise<void> {
  const [row] = await tx
    .select({ id: githubInstallations.id })
    .from(githubInstallations)
    .where(and(eq(githubInstallations.orgId, orgId), eq(githubInstallations.id, installationId)))
    .limit(1);
  if (!row) {
    throw new HttpError(404, `GitHub installation not found: ${installationId}`);
  }
}

async function assertNoRunningTasks(
  tx: DbExecutor,
  orgId: string,
  projectId: string,
  actionLabel: string,
): Promise<void> {
  const running = await tx
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(and(eq(tasks.orgId, orgId), eq(tasks.projectId, projectId), eq(tasks.status, "RUNNING")))
    .limit(1);
  if (running.length > 0) {
    throw new HttpError(
      409,
      `Cannot ${actionLabel} project while task "${running[0]!.title}" is RUNNING. Stop it first.`,
    );
  }
}

async function applySecretWrites(
  vault: TenantVault,
  tx: DbExecutor,
  orgId: string,
  projectId: string,
  secrets: SecretsWriteMap | undefined,
): Promise<void> {
  if (!secrets) return;
  const now = new Date();
  for (const [rawName, value] of Object.entries(secrets)) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const name = SecretNameSchema.parse(rawName);
    const { ciphertext, hint, dekVersion } = await vault.encryptSecret(
      orgId,
      `project:${projectId}`,
      name,
      trimmed,
      tx,
    );
    await tx
      .insert(projectSecrets)
      .values({
        orgId,
        projectId,
        name,
        ciphertext,
        hint,
        dekVersion,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [projectSecrets.projectId, projectSecrets.name],
        set: { ciphertext, hint, dekVersion, updatedAt: now },
      });
  }
}

export async function createProjectRecord(
  deps: Deps,
  orgId: string,
  orgSlug: string,
  input: CreateProjectInput,
): Promise<ProjectRow> {
  const slug = input.slug ?? slugifyProject(input.repository.repo);
  const config = ProjectConfigV3Schema.parse(input.config);
  const configHash = hashProjectConfig(config);
  const now = new Date();

  let resolvedInstallationId = input.githubInstallationId ?? null;
  if (!resolvedInstallationId && deps.githubApp.isEnabled()) {
    try {
      const found = await deps.githubApp.findMatchingInstallationForRepo(
        orgId,
        input.repository.owner,
        input.repository.repo,
      );
      if (found.status === "matched") {
        resolvedInstallationId = found.installation.id;
      }
    } catch {
      // Best-effort auto-linking; never block project creation.
    }
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const previewSlug = await generateUniquePreviewSlug(orgSlug, slug, deps.dbScope);

    try {
      const project = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.orgId, orgId), eq(projects.slug, slug)))
          .limit(1);
        if (existing) {
          throw new HttpError(409, `A project with slug "${slug}" already exists.`);
        }

        if (resolvedInstallationId) {
          await assertInstallationInOrg(tx, orgId, resolvedInstallationId);
        }

        const [created] = await tx
          .insert(projects)
          .values({
            orgId,
            slug,
            previewSlug,
            name: input.name ?? input.repository.repo,
            owner: input.repository.owner,
            repo: input.repository.repo,
            githubInstallationId: resolvedInstallationId,
            defaultBranch: input.repository.defaultBranch,
            config,
            configHash,
            maxConcurrentTasks: input.maxConcurrentTasks,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        const row = created!;
        await syncProjectPrimaryRepo(tx, row);
        await applySecretWrites(deps.vault, tx, orgId, row.id, input.secrets);
        return row;
      });

      deps.registry.invalidateProject(project.id);
      return project;
    } catch (err) {
      const unique = extractPgUniqueInfo(err);
      if (unique.isUnique) {
        if (unique.constraint?.includes("preview_slug") && attempt < 2) {
          continue;
        }
        throw new HttpError(409, `A project with slug "${slug}" already exists.`);
      }
      throw err;
    }
  }

  throw new HttpError(409, `Failed to allocate unique preview slug for project "${slug}".`);
}

export async function updateProjectRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
  input: UpdateProjectInput,
): Promise<ProjectRow> {
  const updated = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const prev = await requireProject(orgId, idOrSlug, tx);
    if (input.githubInstallationId) {
      await assertInstallationInOrg(tx, orgId, input.githubInstallationId);
    }

    const nextConfig = input.config
      ? ProjectConfigV3Schema.parse(input.config)
      : ProjectConfigV3Schema.parse(prev.config);
    const nextConfigHash = hashProjectConfig(nextConfig);
    const now = new Date();

    const [row] = await tx
      .update(projects)
      .set({
        name: input.name ?? prev.name,
        owner: input.repository?.owner ?? prev.owner,
        repo: input.repository?.repo ?? prev.repo,
        defaultBranch: input.repository?.defaultBranch ?? prev.defaultBranch,
        githubInstallationId:
          input.githubInstallationId !== undefined ? input.githubInstallationId : prev.githubInstallationId,
        config: nextConfig,
        configHash: nextConfigHash,
        maxConcurrentTasks: input.maxConcurrentTasks ?? prev.maxConcurrentTasks,
        updatedAt: now,
      })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, prev.id)))
      .returning();

    await syncProjectPrimaryRepo(tx, row!);
    await applySecretWrites(deps.vault, tx, orgId, prev.id, input.secrets);
    return row!;
  });

  deps.registry.invalidateProject(updated.id);
  return updated;
}

export async function updateProjectSettingsRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
  input: UpdateProjectSettingsInput,
): Promise<ProjectRow> {
  if (input.maxConcurrentTasks === undefined && input.models === undefined) {
    throw new HttpError(400, "At least one of maxConcurrentTasks or models is required");
  }

  const updated = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const [project] = await tx
      .select()
      .from(projects)
      .where(
        and(eq(projects.orgId, orgId), isUuid(idOrSlug) ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug)),
      )
      .for("update")
      .limit(1);
    if (!project) {
      throw new HttpError(404, `Project not found: ${idOrSlug}`);
    }

    const now = new Date();
    const setValues: {
      maxConcurrentTasks?: number;
      config?: ProjectConfigV3;
      configHash?: string;
      updatedAt: Date;
    } = { updatedAt: now };

    if (input.maxConcurrentTasks !== undefined) {
      setValues.maxConcurrentTasks = input.maxConcurrentTasks;
    }
    if (input.models !== undefined) {
      const prevConfig = ProjectConfigV3Schema.parse(project.config);
      const nextConfig = ProjectConfigV3Schema.parse({
        ...prevConfig,
        agent: {
          ...prevConfig.agent,
          models: {
            developer: input.models.developer,
            fast: input.models.fast,
          },
        },
      });
      setValues.config = nextConfig;
      setValues.configHash = hashProjectConfig(nextConfig);
    }

    const [row] = await tx
      .update(projects)
      .set(setValues)
      .where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)))
      .returning();

    return row!;
  });

  deps.registry.invalidateProject(updated.id);
  return updated;
}

export async function archiveProjectRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
): Promise<ProjectRow> {
  const updated = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const project = await requireProject(orgId, idOrSlug, tx);
    await assertNoRunningTasks(tx, orgId, project.id, "archive");
    const now = new Date();
    const [row] = await tx
      .update(projects)
      .set({ archivedAt: now, updatedAt: now })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)))
      .returning();
    return row!;
  });
  deps.registry.invalidateProject(updated.id);
  return updated;
}

export async function restoreProjectRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
): Promise<ProjectRow> {
  const updated = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const project = await requireProject(orgId, idOrSlug, tx);
    const now = new Date();
    const [row] = await tx
      .update(projects)
      .set({ archivedAt: null, updatedAt: now })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)))
      .returning();
    return row!;
  });
  deps.registry.invalidateProject(updated.id);
  return updated;
}

export async function deleteProjectRecord(
  deps: Deps,
  workflow: WorkflowService,
  orgId: string,
  idOrSlug: string,
): Promise<DeleteProjectResult> {
  const { project, projectTasks } = await deps.dbScope.forOrg(orgId).query(async (tx) => {
    const foundProject = await requireProject(orgId, idOrSlug, tx);
    const rows = await tx
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(and(eq(tasks.orgId, orgId), eq(tasks.projectId, foundProject.id)));
    return { project: foundProject, projectTasks: rows };
  });

  const tenantArtifacts = TenantArtifactStore.forOrg(deps.artifacts, orgId);

  for (const t of projectTasks) {
    if (t.status === "RUNNING" || t.status === "PAUSED") {
      await workflow.stop(orgId, t.id).catch(() => undefined);
    } else {
      const { activeAgent, activeTest, activeSandboxes } = await deps.dbScope.forOrg(orgId).query(async (tx) => {
        const [a, tr, sbx] = await Promise.all([
          tx
            .select({ executionRef: agentRuns.executionRef })
            .from(agentRuns)
            .where(
              and(
                eq(agentRuns.orgId, orgId),
                eq(agentRuns.taskId, t.id),
                inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]),
              ),
            ),
          tx
            .select({ executionRef: testRuns.executionRef })
            .from(testRuns)
            .where(
              and(
                eq(testRuns.orgId, orgId),
                eq(testRuns.taskId, t.id),
                inArray(testRuns.status, ["QUEUED", "RUNNING"]),
              ),
            ),
          tx
            .select({ executionRef: taskSandboxes.executionRef })
            .from(taskSandboxes)
            .where(
              and(
                eq(taskSandboxes.orgId, orgId),
                eq(taskSandboxes.taskId, t.id),
                inArray(taskSandboxes.status, ["STARTING", "ACTIVE", "IDLE"]),
              ),
            ),
        ]);
        return { activeAgent: a, activeTest: tr, activeSandboxes: sbx };
      });
      for (const r of [...activeAgent, ...activeTest, ...activeSandboxes]) {
        if (r.executionRef) {
          await deps.executionPlane.stop(r.executionRef).catch(() => undefined);
        }
      }
    }

    await workflow.preview.stopPreview(orgId, t.id, "Project deleted").catch(() => undefined);
    await workflow.sandboxManager.stopSandboxesForTask(orgId, t.id, "Project deleted").catch(() => undefined);
    await workflow.flushPendingStopsForTask(t.id);
    await tenantArtifacts.deletePrefix(`tasks/${t.id}/`).catch(() => undefined);
    workflow.dropTaskState(t.id);
    deps.bus.unbindTask(t.id);
  }

  await workflow.preview.stopAllForProject(orgId, project.id, "Project deleted").catch(() => undefined);
  await workflow.e2e.stopRunsForProject(orgId, project.id, "Project deleted").catch(() => undefined);

  await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    await tx.delete(projects).where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)));
  });

  deps.registry.invalidateProject(project.id);
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    tasksDeleted: projectTasks.length,
  };
}

export async function deleteOrganizationRecord(
  deps: Deps,
  workflow: WorkflowService,
  orgId: string,
): Promise<void> {
  const { org, orgProjects } = await deps.dbScope.system().query(async (tx) => {
    const [foundOrg] = await tx
      .select({ id: organizations.id, efsAccessPointId: organizations.efsAccessPointId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    const projs = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.orgId, orgId));
    return { org: foundOrg ?? null, orgProjects: projs };
  });

  if (!org) {
    throw new HttpError(404, `Organization not found: ${orgId}`);
  }

  for (const p of orgProjects) {
    await deleteProjectRecord(deps, workflow, orgId, p.id);
  }

  await deps.artifacts.deletePrefix(`orgs/${orgId}/`).catch(() => undefined);

  if (org.efsAccessPointId) {
    await deps.efsAccessPointManager?.deleteOrgAccessPoint(org.efsAccessPointId);
  }

  deps.registry.invalidateOrg(orgId);
  deps.vault.invalidateOrg(orgId);

  await deps.dbScope.system().transaction(async (tx) => {
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
}

export async function upsertProjectSecretRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
  rawName: string,
  value: string,
): Promise<SecretMeta> {
  const parsedName = SecretNameSchema.safeParse(rawName);
  if (!parsedName.success) {
    throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
  }

  const { projectId, meta } = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const project = await requireProject(orgId, idOrSlug, tx);
    const { ciphertext, hint, dekVersion } = await deps.vault.encryptSecret(
      orgId,
      `project:${project.id}`,
      parsedName.data,
      value,
      tx,
    );
    const now = new Date();
    const [row] = await tx
      .insert(projectSecrets)
      .values({
        orgId,
        projectId: project.id,
        name: parsedName.data,
        ciphertext,
        hint,
        dekVersion,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [projectSecrets.projectId, projectSecrets.name],
        set: { ciphertext, hint, dekVersion, updatedAt: now },
      })
      .returning();

    await tx
      .update(projects)
      .set({ updatedAt: now })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)));

    return {
      projectId: project.id,
      meta: { name: row!.name, hint: row!.hint, updatedAt: row!.updatedAt.toISOString() },
    };
  });

  deps.registry.invalidateProject(projectId);
  return meta;
}

export async function deleteProjectSecretRecord(
  deps: Deps,
  orgId: string,
  idOrSlug: string,
  rawName: string,
): Promise<void> {
  const projectId = await deps.dbScope.forOrg(orgId).transaction(async (tx) => {
    const project = await requireProject(orgId, idOrSlug, tx);
    const now = new Date();
    await tx
      .delete(projectSecrets)
      .where(
        and(
          eq(projectSecrets.orgId, orgId),
          eq(projectSecrets.projectId, project.id),
          eq(projectSecrets.name, rawName),
        ),
      );
    await tx
      .update(projects)
      .set({ updatedAt: now })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, project.id)));
    return project.id;
  });

  deps.registry.invalidateProject(projectId);
}

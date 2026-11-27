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
import { secretCrypto } from "../crypto/secrets.js";
import type { Db } from "../db/index.js";
import { agentRuns, projectSecrets, projects, tasks, testRuns, type ProjectRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { Deps } from "./deps.js";
import { isUuid, requireProject } from "./tasks.js";
import type { WorkflowService } from "./workflow.js";

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
}

async function assertNoRunningTasks(deps: Deps, projectId: string, actionLabel: string): Promise<void> {
  const running = await deps.db
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.status, "RUNNING")))
    .limit(1);
  if (running.length > 0) {
    throw new HttpError(
      409,
      `Cannot ${actionLabel} project while task "${running[0]!.title}" is RUNNING. Stop it first.`,
    );
  }
}

async function applySecretWrites(
  database: Pick<Db, "insert">,
  projectId: string,
  secrets: SecretsWriteMap | undefined,
): Promise<void> {
  if (!secrets) return;
  const now = new Date();
  for (const [rawName, value] of Object.entries(secrets)) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const name = SecretNameSchema.parse(rawName);
    const { ciphertext, hint } = secretCrypto.encrypt(trimmed);
    await database
      .insert(projectSecrets)
      .values({ projectId, name, ciphertext, hint, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [projectSecrets.projectId, projectSecrets.name],
        set: { ciphertext, hint, updatedAt: now },
      });
  }
}

export async function createProjectRecord(
  deps: Deps,
  input: CreateProjectInput,
): Promise<ProjectRow> {
  const slug = input.slug ?? slugifyProject(input.repository.repo);
  const config = ProjectConfigV3Schema.parse(input.config);
  const configHash = hashProjectConfig(config);
  const now = new Date();

  try {
    const project = await deps.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.slug, slug))
        .limit(1);
      if (existing) {
        throw new HttpError(409, `A project with slug "${slug}" already exists.`);
      }

      const [created] = await tx
        .insert(projects)
        .values({
          slug,
          name: input.name ?? input.repository.repo,
          owner: input.repository.owner,
          repo: input.repository.repo,
          defaultBranch: input.repository.defaultBranch,
          config,
          configHash,
          maxConcurrentTasks: input.maxConcurrentTasks,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const row = created!;
      await applySecretWrites(tx, row.id, input.secrets);
      return row;
    });

    deps.registry.invalidateProject(project.id);
    return project;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new HttpError(409, `A project with slug "${slug}" already exists.`);
    }
    throw err;
  }
}

export async function updateProjectRecord(
  deps: Deps,
  idOrSlug: string,
  input: UpdateProjectInput,
): Promise<ProjectRow> {
  const prev = await requireProject(idOrSlug, deps.db);
  const nextConfig = input.config ? ProjectConfigV3Schema.parse(input.config) : ProjectConfigV3Schema.parse(prev.config);
  const nextConfigHash = hashProjectConfig(nextConfig);
  const now = new Date();

  const updated = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(projects)
      .set({
        name: input.name ?? prev.name,
        owner: input.repository?.owner ?? prev.owner,
        repo: input.repository?.repo ?? prev.repo,
        defaultBranch: input.repository?.defaultBranch ?? prev.defaultBranch,
        config: nextConfig,
        configHash: nextConfigHash,
        maxConcurrentTasks: input.maxConcurrentTasks ?? prev.maxConcurrentTasks,
        updatedAt: now,
      })
      .where(eq(projects.id, prev.id))
      .returning();

    await applySecretWrites(tx, prev.id, input.secrets);
    return row!;
  });

  deps.registry.invalidateProject(prev.id);
  return updated;
}

export async function updateProjectSettingsRecord(
  deps: Deps,
  idOrSlug: string,
  input: UpdateProjectSettingsInput,
): Promise<ProjectRow> {
  if (input.maxConcurrentTasks === undefined && input.models === undefined) {
    throw new HttpError(400, "At least one of maxConcurrentTasks or models is required");
  }

  const updated = await deps.db.transaction(async (tx) => {
    const [project] = await tx
      .select()
      .from(projects)
      .where(isUuid(idOrSlug) ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug))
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
      .where(eq(projects.id, project.id))
      .returning();

    return row!;
  });

  deps.registry.invalidateProject(updated.id);
  return updated;
}

export async function archiveProjectRecord(deps: Deps, idOrSlug: string): Promise<ProjectRow> {
  const project = await requireProject(idOrSlug, deps.db);
  await assertNoRunningTasks(deps, project.id, "archive");
  const now = new Date();
  const [updated] = await deps.db
    .update(projects)
    .set({ archivedAt: now, updatedAt: now })
    .where(eq(projects.id, project.id))
    .returning();
  deps.registry.invalidateProject(project.id);
  return updated!;
}

export async function restoreProjectRecord(deps: Deps, idOrSlug: string): Promise<ProjectRow> {
  const project = await requireProject(idOrSlug, deps.db);
  const now = new Date();
  const [updated] = await deps.db
    .update(projects)
    .set({ archivedAt: null, updatedAt: now })
    .where(eq(projects.id, project.id))
    .returning();
  deps.registry.invalidateProject(project.id);
  return updated!;
}

export async function deleteProjectRecord(
  deps: Deps,
  workflow: WorkflowService,
  idOrSlug: string,
): Promise<DeleteProjectResult> {
  const project = await requireProject(idOrSlug, deps.db);

  const projectTasks = await deps.db
    .select({ id: tasks.id, status: tasks.status })
    .from(tasks)
    .where(eq(tasks.projectId, project.id));

  for (const t of projectTasks) {
    if (t.status === "RUNNING") {
      await workflow.stop(t.id).catch(() => undefined);
    } else {
      // Stop any lingering execution refs even for WAITING/FAILED tasks.
      const [activeAgent, activeTest] = await Promise.all([
        deps.db
          .select({ executionRef: agentRuns.executionRef })
          .from(agentRuns)
          .where(and(eq(agentRuns.taskId, t.id), inArray(agentRuns.status, ["QUEUED", "RUNNING"]))),
        deps.db
          .select({ executionRef: testRuns.executionRef })
          .from(testRuns)
          .where(and(eq(testRuns.taskId, t.id), inArray(testRuns.status, ["QUEUED", "RUNNING"]))),
      ]);
      for (const r of [...activeAgent, ...activeTest]) {
        if (r.executionRef) {
          await deps.executionPlane.stop(r.executionRef).catch(() => undefined);
        }
      }
    }
    await workflow.flushPendingStopsForTask(t.id);
    await deps.artifacts.deletePrefix(`tasks/${t.id}/`).catch(() => undefined);
    workflow.dropTaskState(t.id);
    deps.bus.unbindTask(t.id);
  }

  await deps.db.delete(projects).where(eq(projects.id, project.id));
  deps.registry.invalidateProject(project.id);
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    tasksDeleted: projectTasks.length,
  };
}

export async function upsertProjectSecretRecord(
  deps: Deps,
  idOrSlug: string,
  rawName: string,
  value: string,
): Promise<SecretMeta> {
  const project = await requireProject(idOrSlug, deps.db);
  const parsedName = SecretNameSchema.safeParse(rawName);
  if (!parsedName.success) {
    throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
  }
  const { ciphertext, hint } = secretCrypto.encrypt(value);
  const now = new Date();
  const [row] = await deps.db
    .insert(projectSecrets)
    .values({
      projectId: project.id,
      name: parsedName.data,
      ciphertext,
      hint,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [projectSecrets.projectId, projectSecrets.name],
      set: { ciphertext, hint, updatedAt: now },
    })
    .returning();
  await deps.db.update(projects).set({ updatedAt: now }).where(eq(projects.id, project.id));
  deps.registry.invalidateProject(project.id);
  return { name: row!.name, hint: row!.hint, updatedAt: row!.updatedAt.toISOString() };
}

export async function deleteProjectSecretRecord(
  deps: Deps,
  idOrSlug: string,
  rawName: string,
): Promise<void> {
  const project = await requireProject(idOrSlug, deps.db);
  const now = new Date();
  await deps.db
    .delete(projectSecrets)
    .where(and(eq(projectSecrets.projectId, project.id), eq(projectSecrets.name, rawName)));
  await deps.db.update(projects).set({ updatedAt: now }).where(eq(projects.id, project.id));
  deps.registry.invalidateProject(project.id);
}

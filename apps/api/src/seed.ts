import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray } from "drizzle-orm";
import {
  ProjectConfigV3Schema,
  hashProjectConfig,
  type EventType,
  type Finding,
  type ProjectConfigV3,
  type RunKind,
  type RunStatus,
  type TaskStageKind,
  type TaskStatus,
  type Verdict,
} from "@sdlc-ai/shared";
import { TenantArtifactStore, createArtifactStore, type ArtifactStore } from "./artifacts/store.js";
import { defaultTenantVault, type TenantVault } from "./crypto/vault.js";
import { closeDb, db, runMigrations, type Db } from "./db/index.js";
import {
  agentRuns,
  approvals,
  artifacts,
  events,
  orgMembers,
  organizations,
  projects,
  reviews,
  tasks,
  testRuns,
  users,
  type ProjectRow,
  type TaskRow,
} from "./db/schema.js";
import { syncProjectPrimaryRepo, syncTaskPrimaryRepo } from "./db/repos.js";
import { createDbScope, type DbExecutor } from "./db/tenant.js";
import { env } from "./env.js";

export const DEFAULT_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const DEV_USER_ID = "00000000-0000-4000-8000-000000000002";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const sha = () => randomUUID().replace(/-/g, "") + "abcd1234";

export interface SeedOptions {
  reset: boolean;
}

export interface SeedSlugs {
  sdlc: string;
  webApp: string;
}

export interface SeedDatabaseOptions {
  dbInstance?: Db;
  store?: ArtifactStore;
  vault?: TenantVault;
  reset?: boolean;
  slugs?: SeedSlugs;
  quiet?: boolean;
}

export interface SeedResult {
  projects: [ProjectRow, ProjectRow];
  createdProjectSlugs: string[];
  seededTaskCount: number;
  deletedTaskCount: number;
  reset: boolean;
}

const DEFAULT_SEED_SLUGS: SeedSlugs = {
  sdlc: "sdlc-ai",
  webApp: "acme-web",
};

/** Parses CLI flags and env overrides; seeding is strictly non-destructive unless --reset or SDLC_SEED_RESET is set. */
export function parseSeedOptions(
  argv: readonly string[],
  envObj: Readonly<Record<string, string | undefined>> = process.env,
): SeedOptions {
  const hasResetFlag = argv.includes("--reset");
  const envReset = envObj.SDLC_SEED_RESET === "true" || envObj.SDLC_SEED_RESET === "1";
  return { reset: hasResetFlag || envReset };
}

/** Formats a Postgres connection string as host:port/database without exposing credentials. */
export function describeDatabaseTarget(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl);
    const dbName = parsed.pathname.replace(/^\//, "");
    return `${parsed.hostname}:${parsed.port || "5432"}/${dbName}`;
  } catch {
    return "<invalid-url>";
  }
}

export function buildSeedConfigs(): { sdlcConfig: ProjectConfigV3; webAppConfig: ProjectConfigV3 } {
  const sdlcConfig = ProjectConfigV3Schema.parse({
    version: 3,
    vcs: {
      provider: "github",
      createIssueOnTask: false,
      branchTemplate: "task/{{id}}-{{slug}}",
    },
    runtime: {
      toolchains: { pnpm: "9" },
      globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
      sidecars: [
        {
          name: "postgres",
          image: "postgres:16-alpine",
          ports: [5432],
          env: {
            POSTGRES_USER: "sdlc",
            POSTGRES_PASSWORD: "sdlc",
            POSTGRES_DB: "sdlc",
          },
          readyTimeoutSec: 60,
        },
      ],
    },
    scope: {
      globalPaths: ["package.json", "pnpm-lock.yaml"],
      ignorePaths: ["**/*.md", "docs/**"],
    },
    components: [
      {
        id: "shared",
        name: "Shared Package",
        dir: "packages/shared",
        paths: ["packages/shared/**"],
        checks: [{ name: "typecheck", command: "pnpm --filter @sdlc-ai/shared typecheck" }],
        unitTests: [{ name: "test", command: "pnpm --filter @sdlc-ai/shared test" }],
      },
      {
        id: "api",
        name: "API Control Plane",
        dir: "apps/api",
        paths: ["apps/api/**"],
        dependsOn: ["shared"],
        checks: [{ name: "typecheck", command: "pnpm --filter @sdlc-ai/api typecheck" }],
        unitTests: [{ name: "test", command: "pnpm --filter @sdlc-ai/api test" }],
      },
      {
        id: "web",
        name: "Web Dashboard",
        dir: "apps/web",
        paths: ["apps/web/**"],
        dependsOn: ["shared", "api"],
        checks: [{ name: "typecheck", command: "pnpm --filter @sdlc-ai/web typecheck" }],
        verify: {
          runner: "playwright",
          prepare: [{ name: "db-migrate", command: "pnpm --filter @sdlc-ai/api db:migrate" }],
          processes: [
            { name: "api", command: "pnpm --filter @sdlc-ai/api dev", readyUrl: "http://127.0.0.1:3998/health" },
            { name: "web", command: "pnpm --filter @sdlc-ai/web dev", readyUrl: "http://127.0.0.1:3999" },
          ],
          tests: [{ name: "playwright", command: "pnpm --filter @sdlc-ai/web test:e2e" }],
          artifactsDir: "apps/web/test-results",
        },
      },
    ],
    reviewers: [
      { id: "frontend", name: "Frontend Reviewer", preset: "frontend", checklist: ["Check UI components and state"], appliesTo: ["web"] },
      { id: "backend", name: "Backend Reviewer", preset: "backend", checklist: ["Check API validation and DB queries"], appliesTo: ["api", "shared"] },
      { id: "security", name: "Security Reviewer", preset: "security", checklist: ["Check auth, secrets, and input validation"], appliesTo: "all" },
    ],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
      { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
      { id: "verify-web", name: "E2E Verification", kind: "VERIFY_COMPONENT", componentId: "web", onFailure: "reject_to_dev", maxRejectLoops: 1 },
      { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend", "security"], onReject: "human_review" },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
    ],
  });

  const webAppConfig = ProjectConfigV3Schema.parse({
    version: 3,
    vcs: {
      provider: "github",
      createIssueOnTask: false,
      branchTemplate: "task/{{id}}-{{slug}}",
    },
    scope: {
      globalPaths: ["package.json", "package-lock.json", "tsconfig.json"],
      ignorePaths: ["**/*.md", "docs/**"],
    },
    runtime: {
      toolchains: {},
      globalSetup: [{ name: "install", command: "npm ci" }],
    },
    components: [
      {
        id: "web",
        name: "Acme Web SPA",
        dir: ".",
        paths: ["src/**", "public/**", "e2e/**", "package.json", "vite.config.*"],
        checks: [
          { name: "lint", command: "npm run lint" },
          { name: "build", command: "npm run build" },
        ],
        unitTests: [{ name: "vitest", command: "npm test -- --run" }],
        verify: {
          runner: "playwright",
          prepare: [{ name: "build", command: "npm run build" }],
          processes: [
            {
              name: "web",
              command: "npm run preview -- --host 127.0.0.1 --port 4173",
              readyUrl: "http://127.0.0.1:4173",
              readyTimeoutSec: 60,
            },
          ],
          tests: [{ name: "playwright", command: "npx playwright test" }],
          artifactsDir: "test-results",
          coverage: {
            enabled: true,
            testDir: "e2e/specs",
            writeTestsOnMiss: true,
            maxRejectLoops: 1,
          },
        },
      },
    ],
    reviewers: [
      { id: "frontend", name: "Frontend Reviewer", preset: "frontend", checklist: ["Check UI components and accessibility"], appliesTo: ["web"] },
      { id: "security", name: "Security Reviewer", preset: "security", checklist: ["Check XSS and unsafe DOM handling"], appliesTo: "all" },
    ],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
      { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
      { id: "verify-web", name: "Verify SPA", kind: "VERIFY_COMPONENT", componentId: "web", onFailure: "reject_to_dev", maxRejectLoops: 1 },
      { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "security"], onReject: "human_review" },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
    ],
  });

  return { sdlcConfig, webAppConfig };
}

interface SyncedProjectEntry {
  row: ProjectRow;
  created: boolean;
}

async function ensureDefaultOrgAndDevUser(tx: DbExecutor, vault: TenantVault): Promise<string> {
  const now = new Date();
  await tx
    .insert(users)
    .values({
      id: DEV_USER_ID,
      githubId: "dev-local",
      githubLogin: "dev",
      name: "Local Developer",
      email: "dev@local.invalid",
      verifiedEmails: ["dev@local.invalid"],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: users.githubId,
      set: {
        githubLogin: "dev",
        name: "Local Developer",
        email: "dev@local.invalid",
        verifiedEmails: ["dev@local.invalid"],
        updatedAt: now,
      },
    });

  const [devUser] = await tx
    .select()
    .from(users)
    .where(eq(users.githubId, "dev-local"))
    .limit(1);
  if (!devUser) {
    throw new Error("Failed to upsert dev user during seed");
  }

  const [existingOrg] = await tx
    .select()
    .from(organizations)
    .where(eq(organizations.slug, "default"))
    .limit(1);

  let orgId: string;
  if (existingOrg) {
    orgId = existingOrg.id;
  } else {
    const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
    await tx
      .insert(organizations)
      .values({
        id: DEFAULT_ORG_ID,
        slug: "default",
        name: "Default Organization",
        isPersonal: false,
        encryptedDek,
        dekVersion,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: organizations.slug });

    const [createdOrg] = await tx
      .select()
      .from(organizations)
      .where(eq(organizations.slug, "default"))
      .limit(1);
    if (!createdOrg) {
      throw new Error("Failed to ensure default organization during seed");
    }
    orgId = createdOrg.id;
  }

  await tx
    .insert(orgMembers)
    .values({
      orgId,
      userId: devUser.id,
      role: "owner",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] });

  return orgId;
}

async function syncSeedProjects(options: {
  tx: DbExecutor;
  orgId: string;
  reset: boolean;
  slugs: SeedSlugs;
  log: (msg: string) => void;
}): Promise<SyncedProjectEntry[]> {
  const { tx, orgId, reset, slugs, log } = options;
  const { sdlcConfig, webAppConfig } = buildSeedConfigs();
  const defs = [
    {
      orgId,
      slug: slugs.sdlc,
      previewSlug: slugs.sdlc,
      name: "SDLC-AI Platform",
      owner: "example",
      repo: "sdlc-ai",
      defaultBranch: "main",
      config: sdlcConfig,
      configHash: hashProjectConfig(sdlcConfig),
      maxConcurrentTasks: 3,
    },
    {
      orgId,
      slug: slugs.webApp,
      previewSlug: slugs.webApp,
      name: "Acme Web",
      owner: "acme",
      repo: "acme-web",
      defaultBranch: "main",
      config: webAppConfig,
      configHash: hashProjectConfig(webAppConfig),
      maxConcurrentTasks: 2,
    },
  ];

  const out: SyncedProjectEntry[] = [];
  for (const def of defs) {
    const [existing] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.orgId, orgId), eq(projects.slug, def.slug)))
      .limit(1);
    if (!existing) {
      const [inserted] = await tx.insert(projects).values(def).returning();
      await syncProjectPrimaryRepo(tx, inserted!);
      out.push({ row: inserted!, created: true });
      continue;
    }

    if (!reset) {
      log(`[seed] Project "${def.slug}" already exists — preserving existing config (pass --reset to reset seed projects and tasks).`);
      await syncProjectPrimaryRepo(tx, existing);
      out.push({ row: existing, created: false });
      continue;
    }

    const [updated] = await tx
      .update(projects)
      .set({
        name: def.name,
        owner: def.owner,
        repo: def.repo,
        defaultBranch: def.defaultBranch,
        config: def.config,
        configHash: def.configHash,
        maxConcurrentTasks: def.maxConcurrentTasks,
        archivedAt: null,
        updatedAt: new Date(),
      })
      .where(and(eq(projects.orgId, orgId), eq(projects.id, existing.id)))
      .returning();
    await syncProjectPrimaryRepo(tx, updated!);
    out.push({ row: updated!, created: false });
  }
  return out;
}

/** Seeds sample projects and tasks; skips existing projects and leaves tasks untouched unless reset=true. */
export async function seedDatabase(options: SeedDatabaseOptions = {}): Promise<SeedResult> {
  const dbInstance = options.dbInstance ?? db;
  const dbScope = createDbScope(dbInstance);
  const store = options.store ?? createArtifactStore({ kind: "fs", dir: env.ARTIFACTS_DIR });
  const vault = options.vault ?? defaultTenantVault;
  const reset = options.reset ?? false;
  const slugs = options.slugs ?? DEFAULT_SEED_SLUGS;
  const log = options.quiet ? () => undefined : (msg: string) => console.log(msg);

  return dbScope.system().transaction(async (tx) => {
    const orgId = await ensureDefaultOrgAndDevUser(tx, vault);
    const tenantStore = TenantArtifactStore.forOrg(store, orgId);
    const synced = await syncSeedProjects({ tx, orgId, reset, slugs, log });
    const sdlcEntry = synced[0]!;
    const webAppEntry = synced[1]!;
    const sdlcProj = sdlcEntry.row;
    const webAppProj = webAppEntry.row;

    let deletedTaskCount = 0;
    if (reset) {
      const seedProjectIds = [sdlcProj.id, webAppProj.id];
      const existingSeedTasks = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), inArray(tasks.projectId, seedProjectIds)));
      for (const t of existingSeedTasks) {
        await tenantStore.deletePrefix(`tasks/${t.id}/`).catch(() => undefined);
        await store.deletePrefix(`tasks/${t.id}/`).catch(() => undefined);
      }
      if (existingSeedTasks.length > 0) {
        const deletedRows = await tx
          .delete(tasks)
          .where(and(eq(tasks.orgId, orgId), inArray(tasks.projectId, seedProjectIds)))
          .returning({ id: tasks.id });
        deletedTaskCount = deletedRows.length;
      }
    }

    let prSeq = 120;
    let seededTaskCount = 0;

    const emitEvent = async (
      task: TaskRow,
      type: EventType,
      payload: Record<string, unknown>,
      agoMinutes: number,
    ) => {
      await tx.insert(events).values({
        orgId: task.orgId,
        taskId: task.id,
        type,
        payload,
        createdAt: minutesAgo(agoMinutes),
      });
    };

    const createTaskRow = async (input: {
      project: ProjectRow;
      title: string;
      description: string;
      stageId: string;
      stageKind: TaskStageKind;
      stageVisit: number;
      status: TaskStatus;
      ageMinutes: number;
      stageEnteredMinutesAgo: number;
      plan?: string;
      withPr?: boolean;
      merged?: boolean;
    }): Promise<TaskRow> => {
      const id = randomUUID();
      const slug = input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36);
      const prNum = input.withPr ? ++prSeq : null;
      const config = ProjectConfigV3Schema.parse(input.project.config);

      const [row] = await tx
        .insert(tasks)
        .values({
          id,
          orgId: input.project.orgId,
          projectId: input.project.id,
          title: input.title,
          description: input.description,
          stageId: input.stageId,
          stageKind: input.stageKind,
          stageVisit: input.stageVisit,
          status: input.status,
          rejectCounts: {},
          plan: input.plan ?? null,
          branchName: input.stageKind === "TODO" ? null : `task/${id.slice(0, 8)}-${slug}`,
          pullRequestNumber: prNum,
          pullRequestUrl: prNum ? `https://github.com/${input.project.owner}/${input.project.repo}/pull/${prNum}` : null,
          mergedCommitSha: input.merged ? sha() : null,
          configHash: input.stageKind === "TODO" ? null : input.project.configHash,
          configSnapshot: input.stageKind === "TODO" ? null : config,
          stageEnteredAt: minutesAgo(input.stageEnteredMinutesAgo),
          createdAt: minutesAgo(input.ageMinutes),
          updatedAt: minutesAgo(1),
        })
        .returning();
      await syncTaskPrimaryRepo(tx, row!);

      seededTaskCount += 1;
      await emitEvent(row!, "TASK_CREATED", { taskId: row!.id, title: row!.title }, input.ageMinutes);
      return row!;
    };

    const seedAgentRun = async (input: {
      task: TaskRow;
      stageId: string;
      stageVisit: number;
      agent: RunKind;
      reviewerId?: string | null;
      componentId?: string | null;
      status: RunStatus;
      agoMinutes: number;
      logContent: string;
    }) => {
      const runId = randomUUID();
      const model = input.agent === "DEVELOPER" ? env.MODEL_DEVELOPER : env.MODEL_FAST;
      const [row] = await tx
        .insert(agentRuns)
        .values({
          id: runId,
          orgId: input.task.orgId,
          taskId: input.task.id,
          stageId: input.stageId,
          stageVisit: input.stageVisit,
          agent: input.agent,
          reviewerId: input.reviewerId ?? null,
          componentId: input.componentId ?? null,
          status: input.status,
          attempt: 1,
          opencodeSessionId: `ses_seed_${runId.slice(0, 8)}`,
          model,
          startedAt: minutesAgo(input.agoMinutes),
          completedAt: minutesAgo(Math.max(0, input.agoMinutes - 1)),
          exitCode: input.status === "COMPLETED" ? 0 : 1,
          createdAt: minutesAgo(input.agoMinutes),
        })
        .returning();

      const stored = await tenantStore.put(
        `tasks/${input.task.id}/runs/${runId}/run.log`,
        input.logContent,
        "text/plain; charset=utf-8",
      );
      await tx.insert(artifacts).values({
        orgId: input.task.orgId,
        taskId: input.task.id,
        stageId: input.stageId,
        agentRunId: runId,
        type: "LOG",
        name: "run.log",
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
        createdAt: minutesAgo(Math.max(0, input.agoMinutes - 1)),
      });

      await emitEvent(
        input.task,
        "AGENT_RUN_COMPLETED",
        { agentRunId: runId, agent: input.agent, reviewerId: input.reviewerId ?? null },
        Math.max(0, input.agoMinutes - 1),
      );
      return row!;
    };

    const seedVerifyRun = async (input: {
      task: TaskRow;
      stageId: string;
      stageVisit: number;
      componentId: string;
      command: string;
      agoMinutes: number;
    }) => {
      const runId = randomUUID();
      const summaryMarkdown = `Verification passed for **${input.componentId}**: 8 passed (14.2s).`;
      const [row] = await tx
        .insert(testRuns)
        .values({
          id: runId,
          orgId: input.task.orgId,
          taskId: input.task.id,
          stageId: input.stageId,
          stageVisit: input.stageVisit,
          componentId: input.componentId,
          command: input.command,
          status: "COMPLETED",
          attempt: 1,
          exitCode: 0,
          passed: 8,
          failed: 0,
          skipped: 0,
          durationMs: 14_200,
          summaryMarkdown,
          coverageChecked: true,
          startedAt: minutesAgo(input.agoMinutes),
          completedAt: minutesAgo(Math.max(0, input.agoMinutes - 1)),
          createdAt: minutesAgo(input.agoMinutes),
        })
        .returning();

      const reportHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Verification Report</title></head><body><h1>Verification Passed</h1><p>${summaryMarkdown}</p></body></html>`;
      const stored = await tenantStore.put(
        `tasks/${input.task.id}/runs/${runId}/playwright-report/index.html`,
        reportHtml,
        "text/html; charset=utf-8",
      );
      await tx.insert(artifacts).values({
        orgId: input.task.orgId,
        taskId: input.task.id,
        stageId: input.stageId,
        testRunId: runId,
        type: "REPORT",
        name: "playwright-report/index.html",
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
        createdAt: minutesAgo(Math.max(0, input.agoMinutes - 1)),
      });

      await emitEvent(
        input.task,
        "VERIFY_COMPLETED",
        { testRunId: runId, componentId: input.componentId, passed: true },
        Math.max(0, input.agoMinutes - 1),
      );
      return row!;
    };

    const seedReview = async (input: {
      task: TaskRow;
      stageId: string;
      stageVisit: number;
      reviewerId: string;
      verdict: Verdict;
      findings: Finding[];
      agoMinutes: number;
    }) => {
      const agentRun = await seedAgentRun({
        task: input.task,
        stageId: input.stageId,
        stageVisit: input.stageVisit,
        agent: "REVIEWER",
        reviewerId: input.reviewerId,
        status: "COMPLETED",
        agoMinutes: input.agoMinutes,
        logContent: `[reviewer:${input.reviewerId}] Verdict: ${input.verdict}\n`,
      });

      const [row] = await tx
        .insert(reviews)
        .values({
          orgId: input.task.orgId,
          taskId: input.task.id,
          stageId: input.stageId,
          stageVisit: input.stageVisit,
          agentRunId: agentRun.id,
          reviewerId: input.reviewerId,
          verdict: input.verdict,
          findings: input.findings,
          createdAt: minutesAgo(Math.max(0, input.agoMinutes - 1)),
        })
        .returning();

      await emitEvent(
        input.task,
        "REVIEW_COMPLETED",
        { reviewId: row!.id, reviewerId: input.reviewerId, verdict: input.verdict, findingCount: input.findings.length },
        Math.max(0, input.agoMinutes - 1),
      );
      return row!;
    };

    if (reset || sdlcEntry.created) {
      // 1. sdlc-ai: TODO / READY
      await createTaskRow({
        project: sdlcProj,
        title: "Add pipeline stage duration metrics to task detail",
        description: "Show per-stage elapsed time in the task detail timeline header.",
        stageId: "TODO",
        stageKind: "TODO",
        stageVisit: 1,
        status: "READY",
        ageMinutes: 10,
        stageEnteredMinutesAgo: 10,
      });

      // 2. sdlc-ai: PLANNING / WAITING (plan approval)
      {
        const plan = [
          "1. Update `apps/api/src/pipeline/workflow.ts` to persist stage duration metadata.",
          "2. Add unit tests in `apps/api/src/pipeline/workflow.test.ts`.",
          "3. Run `pnpm --filter @sdlc-ai/api typecheck` and `pnpm --filter @sdlc-ai/api test`.",
        ].join("\n");
        const t = await createTaskRow({
          project: sdlcProj,
          title: "Support webhook notifications on stage transitions",
          description: "Emit signed outbound webhook deliveries whenever a task enters HUMAN_REVIEW or DONE.",
          stageId: "planning",
          stageKind: "PLANNING",
          stageVisit: 1,
          status: "WAITING",
          ageMinutes: 25,
          stageEnteredMinutesAgo: 20,
          plan,
        });
        await seedAgentRun({
          task: t,
          stageId: "planning",
          stageVisit: 1,
          agent: "PLANNER",
          status: "COMPLETED",
          agoMinutes: 22,
          logContent: "[planner] Explored repository\n[planner] Produced implementation plan.\n",
        });
        const [ap] = await tx
          .insert(approvals)
          .values({
            orgId: t.orgId,
            taskId: t.id,
            stageId: "planning",
            stageVisit: 1,
            status: "PENDING",
            createdAt: minutesAgo(20),
          })
          .returning();
        await emitEvent(t, "APPROVAL_REQUESTED", { approvalId: ap!.id, stageId: "planning", stageVisit: 1 }, 20);
      }

      // 3. sdlc-ai: HUMAN_REVIEW / WAITING (full history: planner, dev, verify, 3 reviews, approval)
      {
        const plan = [
          "1. Enforce strict Zod validation on project secret names.",
          "2. Add regression tests in `apps/api/src/routes/internal.test.ts`.",
        ].join("\n");
        const t = await createTaskRow({
          project: sdlcProj,
          title: "Harden secret redaction across internal proxy errors",
          description: "Ensure upstream fetch errors never leak decrypted project tokens in logs or responses.",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          stageVisit: 1,
          status: "WAITING",
          ageMinutes: 90,
          stageEnteredMinutesAgo: 15,
          plan,
          withPr: true,
        });
        await seedAgentRun({
          task: t,
          stageId: "planning",
          stageVisit: 1,
          agent: "PLANNER",
          status: "COMPLETED",
          agoMinutes: 85,
          logContent: "[planner] Plan approved.\n",
        });
        await seedAgentRun({
          task: t,
          stageId: "development",
          stageVisit: 1,
          agent: "DEVELOPER",
          status: "COMPLETED",
          agoMinutes: 65,
          logContent: "[developer] Updated error redaction and added unit tests.\n",
        });
        await seedVerifyRun({
          task: t,
          stageId: "verify-web",
          stageVisit: 1,
          componentId: "web",
          command: "pnpm --filter @sdlc-ai/web test:e2e",
          agoMinutes: 40,
        });
        await seedReview({
          task: t,
          stageId: "agent-review",
          stageVisit: 1,
          reviewerId: "backend",
          verdict: "PASS",
          findings: [
            {
              severity: "INFO",
              message: "All proxy error paths redact candidate secrets cleanly.",
              file: "apps/api/src/routes/internal.ts",
              line: 444,
            },
          ],
          agoMinutes: 25,
        });
        await seedReview({
          task: t,
          stageId: "agent-review",
          stageVisit: 1,
          reviewerId: "security",
          verdict: "PASS",
          findings: [],
          agoMinutes: 24,
        });
        const [ap] = await tx
          .insert(approvals)
          .values({
            orgId: t.orgId,
            taskId: t.id,
            stageId: "human-review",
            stageVisit: 1,
            status: "PENDING",
            createdAt: minutesAgo(15),
          })
          .returning();
        await emitEvent(t, "APPROVAL_REQUESTED", { approvalId: ap!.id, stageId: "human-review", stageVisit: 1 }, 15);
      }
    } else {
      log(`[seed] Project "${sdlcProj.slug}" already exists — skipping sample tasks (pass --reset to recreate).`);
    }

    if (reset || webAppEntry.created) {
      // 4. acme-web: TODO / READY
      await createTaskRow({
        project: webAppProj,
        title: "Add keyboard shortcuts for command palette",
        description: "Allow Cmd/Ctrl+K to open quick navigation and Escape to dismiss.",
        stageId: "TODO",
        stageKind: "TODO",
        stageVisit: 1,
        status: "READY",
        ageMinutes: 12,
        stageEnteredMinutesAgo: 12,
      });

      // 5. acme-web: DONE / COMPLETED
      {
        const plan = [
          "1. Add theme switcher control to `src/components/ThemeToggle.tsx`.",
          "2. Add Vitest unit test and Playwright E2E check.",
        ].join("\n");
        const t = await createTaskRow({
          project: webAppProj,
          title: "Add dark mode toggle to user settings",
          description: "Allow users to switch between light and dark themes with persisted preference.",
          stageId: "DONE",
          stageKind: "DONE",
          stageVisit: 1,
          status: "COMPLETED",
          ageMinutes: 180,
          stageEnteredMinutesAgo: 110,
          plan,
          withPr: true,
          merged: true,
        });
        await seedAgentRun({
          task: t,
          stageId: "planning",
          stageVisit: 1,
          agent: "PLANNER",
          status: "COMPLETED",
          agoMinutes: 175,
          logContent: "[planner] Plan ready.\n",
        });
        await seedAgentRun({
          task: t,
          stageId: "development",
          stageVisit: 1,
          agent: "DEVELOPER",
          status: "COMPLETED",
          agoMinutes: 155,
          logContent: "[developer] Implemented theme toggle and Vitest specs.\n",
        });
        await seedVerifyRun({
          task: t,
          stageId: "verify-web",
          stageVisit: 1,
          componentId: "web",
          command: "npx playwright test",
          agoMinutes: 135,
        });
        await seedReview({
          task: t,
          stageId: "agent-review",
          stageVisit: 1,
          reviewerId: "frontend",
          verdict: "PASS",
          findings: [
            {
              severity: "INFO",
              message: "Accessible aria-pressed state verified on theme toggle buttons.",
              file: "src/components/ThemeToggle.tsx",
              line: 42,
            },
          ],
          agoMinutes: 125,
        });
        await tx.insert(approvals).values({
          orgId: t.orgId,
          taskId: t.id,
          stageId: "human-review",
          stageVisit: 1,
          status: "APPROVED",
          createdAt: minutesAgo(120),
          decidedAt: minutesAgo(112),
        });
        await emitEvent(t, "MERGED", { sha: t.mergedCommitSha, pullRequestNumber: t.pullRequestNumber }, 111);
        await emitEvent(t, "TASK_STATUS_CHANGED", { status: "COMPLETED", stageId: "DONE", stageKind: "DONE" }, 110);
      }
    } else {
      log(`[seed] Project "${webAppProj.slug}" already exists — skipping sample tasks (pass --reset to recreate).`);
    }

    const createdProjectSlugs = synced.filter((entry) => entry.created).map((entry) => entry.row.slug);
    log(
      `[seed] Done (created projects: ${createdProjectSlugs.length}, deleted tasks: ${deletedTaskCount}, seeded tasks: ${seededTaskCount}) across ${sdlcProj.slug}, ${webAppProj.slug}`,
    );
    return {
      projects: [sdlcProj, webAppProj],
      createdProjectSlugs,
      seededTaskCount,
      deletedTaskCount,
      reset,
    };
  });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const { reset } = parseSeedOptions(process.argv.slice(2), process.env);
  console.log(`[seed] Target DB: ${describeDatabaseTarget(env.DATABASE_URL)} (mode: ${reset ? "RESET" : "safe/additive"})`);
  runMigrations()
    .then(() => seedDatabase({ reset }))
    .then(() => closeDb())
    .catch(async (e) => {
      console.error("[seed] failed:", e);
      await closeDb().catch(() => undefined);
      process.exit(1);
    });
}

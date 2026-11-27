import { randomUUID } from "node:crypto";
import {
  PRESETS_BY_ID,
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
import { createArtifactStore } from "./artifacts/store.js";
import { closeDb, db, runMigrations } from "./db/index.js";
import {
  agentRuns,
  approvals,
  artifacts,
  events,
  projects,
  reviews,
  tasks,
  testRuns,
  type ProjectRow,
  type TaskRow,
} from "./db/schema.js";
import { env } from "./env.js";

const store = createArtifactStore({ kind: "fs", dir: env.ARTIFACTS_DIR });
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const sha = () => randomUUID().replace(/-/g, "") + "abcd1234";

function buildSeedConfigs(): { sdlcConfig: ProjectConfigV3; readPunjabiConfig: ProjectConfigV3 } {
  const monorepoBase = PRESETS_BY_ID["node-monorepo"]!.config;
  const sdlcConfig = ProjectConfigV3Schema.parse({
    ...monorepoBase,
    vcs: {
      provider: "github",
      createIssueOnTask: false,
      branchTemplate: "task/{{id}}-{{slug}}",
    },
    runtime: {
      ...monorepoBase.runtime,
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
          readyCmd: "pg_isready -h 127.0.0.1 -p 5432 -U sdlc",
          readyTimeoutSec: 60,
        },
      ],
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
            { name: "api", command: "pnpm --filter @sdlc-ai/api dev", readyUrl: "http://127.0.0.1:4000/health" },
            { name: "web", command: "pnpm --filter @sdlc-ai/web dev", readyUrl: "http://127.0.0.1:3000" },
          ],
          tests: [{ name: "playwright", command: "pnpm --filter @sdlc-ai/web test:e2e" }],
          artifactsDir: "apps/web/test-results",
        },
      },
    ],
  });

  const staticSpaBase = PRESETS_BY_ID["static-spa"]!.config;
  const readPunjabiConfig = ProjectConfigV3Schema.parse({
    ...staticSpaBase,
    vcs: {
      provider: "github",
      createIssueOnTask: false,
      branchTemplate: "task/{{id}}-{{slug}}",
    },
  });

  return { sdlcConfig, readPunjabiConfig };
}

async function syncSeedProjects(): Promise<ProjectRow[]> {
  const { sdlcConfig, readPunjabiConfig } = buildSeedConfigs();
  const defs = [
    {
      slug: "sdlc-ai",
      name: "SDLC-AI Platform",
      owner: "sumrender",
      repo: "sdlc-ai",
      defaultBranch: "main",
      config: sdlcConfig,
      configHash: hashProjectConfig(sdlcConfig),
      maxConcurrentTasks: 3,
    },
    {
      slug: "read-punjabi",
      name: "Read Punjabi",
      owner: "sumrender",
      repo: "read-punjabi",
      defaultBranch: "main",
      config: readPunjabiConfig,
      configHash: hashProjectConfig(readPunjabiConfig),
      maxConcurrentTasks: 2,
    },
  ];

  const out: ProjectRow[] = [];
  for (const def of defs) {
    const [row] = await db
      .insert(projects)
      .values(def)
      .onConflictDoUpdate({
        target: projects.slug,
        set: {
          name: def.name,
          owner: def.owner,
          repo: def.repo,
          defaultBranch: def.defaultBranch,
          config: def.config,
          configHash: def.configHash,
          maxConcurrentTasks: def.maxConcurrentTasks,
          archivedAt: null,
          updatedAt: new Date(),
        },
      })
      .returning();
    out.push(row!);
  }
  return out;
}

async function main(): Promise<void> {
  await runMigrations();
  const synced = await syncSeedProjects();
  const sdlcProj = synced[0]!;
  const punjabiProj = synced[1]!;

  const existingTasks = await db.select({ id: tasks.id }).from(tasks);
  for (const t of existingTasks) {
    await store.deletePrefix(`tasks/${t.id}/`).catch(() => undefined);
  }
  await db.delete(tasks);

  let prSeq = 120;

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

    const [row] = await db
      .insert(tasks)
      .values({
        id,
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

    await emitEvent(row!, "TASK_CREATED", { taskId: row!.id, title: row!.title }, input.ageMinutes);
    return row!;
  };

  const emitEvent = async (
    task: TaskRow,
    type: EventType,
    payload: Record<string, unknown>,
    agoMinutes: number,
  ) => {
    await db.insert(events).values({
      taskId: task.id,
      type,
      payload,
      createdAt: minutesAgo(agoMinutes),
    });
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
    const [row] = await db
      .insert(agentRuns)
      .values({
        id: runId,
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

    const stored = await store.put(
      `tasks/${input.task.id}/runs/${runId}/run.log`,
      input.logContent,
      "text/plain; charset=utf-8",
    );
    await db.insert(artifacts).values({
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
    const [row] = await db
      .insert(testRuns)
      .values({
        id: runId,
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
    const stored = await store.put(
      `tasks/${input.task.id}/runs/${runId}/playwright-report/index.html`,
      reportHtml,
      "text/html; charset=utf-8",
    );
    await db.insert(artifacts).values({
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

    const [row] = await db
      .insert(reviews)
      .values({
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
    const [ap] = await db
      .insert(approvals)
      .values({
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
    const [ap] = await db
      .insert(approvals)
      .values({
        taskId: t.id,
        stageId: "human-review",
        stageVisit: 1,
        status: "PENDING",
        createdAt: minutesAgo(15),
      })
      .returning();
    await emitEvent(t, "APPROVAL_REQUESTED", { approvalId: ap!.id, stageId: "human-review", stageVisit: 1 }, 15);
  }

  // 4. read-punjabi: TODO / READY
  await createTaskRow({
    project: punjabiProj,
    title: "Add keyboard shortcuts for Gurmukhi flashcards",
    description: "Allow Space to flip the card and Left/Right arrows to move between lessons.",
    stageId: "TODO",
    stageKind: "TODO",
    stageVisit: 1,
    status: "READY",
    ageMinutes: 12,
    stageEnteredMinutesAgo: 12,
  });

  // 5. read-punjabi: DONE / COMPLETED
  {
    const plan = [
      "1. Add audio playback rate selector (0.75x / 1.0x) to `src/components/LessonPlayer.tsx`.",
      "2. Add Vitest unit test and Playwright E2E check.",
    ].join("\n");
    const t = await createTaskRow({
      project: punjabiProj,
      title: "Add playback speed toggle to lesson audio",
      description: "Learners can slow down Gurmukhi pronunciation audio to 0.75x.",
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
      logContent: "[developer] Implemented playback speed selector and Vitest specs.\n",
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
          message: "Accessible aria-pressed state verified on speed toggle buttons.",
          file: "src/components/LessonPlayer.tsx",
          line: 42,
        },
      ],
      agoMinutes: 125,
    });
    await db.insert(approvals).values({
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

  const count = await db.select({ id: tasks.id }).from(tasks);
  console.log(`[seed] Seeded ${count.length} tasks across ${synced.length} projects (${sdlcProj.slug}, ${punjabiProj.slug})`);
}

main()
  .then(() => closeDb())
  .catch(async (e) => {
    console.error("[seed] failed:", e);
    await closeDb().catch(() => undefined);
    process.exit(1);
  });

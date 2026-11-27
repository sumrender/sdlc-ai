import { serve } from "@hono/node-server";
import { inArray, isNull } from "drizzle-orm";
import { closeDb, db, runMigrations } from "./db/index.js";
import { agentRuns, projects, testRuns } from "./db/schema.js";
import { env, isDockerExecutionPlane } from "./env.js";
import { bus } from "./events/bus.js";
import { createDeps } from "./pipeline/deps.js";
import { WorkflowService } from "./pipeline/workflow.js";
import { createApp } from "./routes/app.js";
import { checkSandboxImage } from "./sandbox/image-stamp.js";

const DEPLOY_POLL_MS = 5_000;
const RECONCILE_INTERVAL_MS = 10_000;

async function collectActiveExecutionRefs(): Promise<Set<string>> {
  const [liveAgents, liveTests] = await Promise.all([
    db
      .select({ executionRef: agentRuns.executionRef })
      .from(agentRuns)
      .where(inArray(agentRuns.status, ["QUEUED", "RUNNING"])),
    db
      .select({ executionRef: testRuns.executionRef })
      .from(testRuns)
      .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
  ]);

  const refs = new Set<string>();
  for (const row of [...liveAgents, ...liveTests]) {
    if (row.executionRef) refs.add(row.executionRef);
  }
  return refs;
}

async function main(): Promise<void> {
  await runMigrations();

  if (!env.SDLC_FAKES) {
    await bus.connect(env.DATABASE_URL);
  } else {
    console.warn("[api] SDLC_FAKES=true — ExecutionPlane, VCS, and deploy providers are in-memory fakes");
  }

  const deps = createDeps();
  const workflow = new WorkflowService(deps);
  const app = createApp(workflow);

  const activeRefs = await collectActiveExecutionRefs();
  await deps.executionPlane.sweepOrphans(activeRefs).catch((err) => {
    console.warn("[api] startup sweepOrphans failed:", err);
  });

  const dbProjects = await db.select().from(projects).where(isNull(projects.archivedAt));
  for (const p of dbProjects) {
    const runtime = await deps.registry.forProject(p.id);
    const token = runtime.secrets.GITHUB_TOKEN ?? (env.SDLC_FAKES ? "fake-token" : "");
    if (token) {
      const github = await runtime.vcs.testConnection({ owner: p.owner, repo: p.repo }, token);
      if (github.ok) {
        console.log(`[api] [${p.slug}] GitHub connected as ${github.login} to ${p.owner}/${p.repo}`);
      } else {
        console.warn(`[api] [${p.slug}] GitHub check failed: ${github.error}`);
      }
    } else {
      console.warn(`[api] [${p.slug}] GITHUB_TOKEN not yet configured in Project Settings`);
    }
  }

  if (!env.SDLC_FAKES && isDockerExecutionPlane(env.EXECUTION_PLANE)) {
    const checkedImages = new Set<string>();
    for (const p of dbProjects) {
      const runtime = await deps.registry.forProject(p.id);
      if (checkedImages.has(runtime.sandboxImage)) continue;
      checkedImages.add(runtime.sandboxImage);
      const image = await checkSandboxImage(runtime.sandboxImage, env.DOCKER_BIN);
      if (image.ok) {
        console.log(`[api] sandbox image ${runtime.sandboxImage} compatible with v3 worker-agent`);
      } else {
        console.warn(`[api] SANDBOX IMAGE WARNING (${runtime.sandboxImage}) — ${image.warning}`);
      }
    }
  }

  if (env.SDLC_RESUME_ON_START) {
    await workflow.recover();
  } else {
    console.warn("[api] SDLC_RESUME_ON_START=false — open Tasks are not resumed on boot");
  }

  const deployTicker = setInterval(() => {
    void workflow.pollDeployments().catch((e) => console.error("[api] deployment poll failed", e));
  }, DEPLOY_POLL_MS);

  const reconcileTicker = setInterval(() => {
    void workflow.reconcileActiveRuns().catch((e) => console.error("[api] reconciler failed", e));
  }, RECONCILE_INTERVAL_MS);

  const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
    console.log(`[api] listening on http://localhost:${info.port} (${dbProjects.length} active project(s) in DB)`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(deployTicker);
    clearInterval(reconcileTicker);
    server.close();
    void (async () => {
      try {
        await deps.executionPlane.sweepOrphans(new Set());
      } catch {
        // Ignore best-effort shutdown sweep errors.
      }
      await bus.close().catch(() => undefined);
      await closeDb().catch(() => undefined);
      process.exit(0);
    })();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error("[api] fatal:", e);
  process.exit(1);
});

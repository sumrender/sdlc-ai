import http from "node:http";
import { getRequestListener } from "@hono/node-server";
import { inArray, isNull } from "drizzle-orm";
import { closeDb, db, runMigrations } from "./db/index.js";
import { agentRuns, projects, taskPreviews, taskSandboxes, testRuns } from "./db/schema.js";
import { env } from "./env.js";
import { bus } from "./events/bus.js";
import { createDeps } from "./pipeline/deps.js";
import { isControlPlaneTestRunRef } from "./pipeline/github-checks.js";
import { WorkflowService } from "./pipeline/workflow.js";
import { PreviewProxy } from "./preview/proxy.js";
import { createApp } from "./routes/app.js";

const DEPLOY_POLL_MS = 5_000;
const RECONCILE_INTERVAL_MS = 10_000;

async function collectActiveExecutionRefs(): Promise<Set<string>> {
  const [liveAgents, liveTests, livePreviews, liveSandboxes] = await Promise.all([
    db
      .select({ executionRef: agentRuns.executionRef })
      .from(agentRuns)
      .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
    db
      .select({ executionRef: testRuns.executionRef })
      .from(testRuns)
      .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
    db
      .select({ executionRef: taskPreviews.executionRef })
      .from(taskPreviews)
      .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"])),
    db
      .select({ executionRef: taskSandboxes.executionRef })
      .from(taskSandboxes)
      .where(inArray(taskSandboxes.status, ["STARTING", "ACTIVE", "IDLE"])),
  ]);

  const refs = new Set<string>();
  for (const row of [...liveAgents, ...liveTests, ...livePreviews, ...liveSandboxes]) {
    if (row.executionRef && !isControlPlaneTestRunRef(row.executionRef)) {
      refs.add(row.executionRef);
    }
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

  const runtimeImg = await deps.executionPlane.checkRuntimeHealth();
  if (runtimeImg.ok) {
    console.log(`[api] execution plane ${deps.executionPlane.kind} runtime is healthy`);
  } else {
    console.warn(
      `[api] RUNTIME IMAGE WARNING (${env.RUNTIME_IMAGE}, ${deps.executionPlane.kind}) — ${runtimeImg.warning}`,
    );
  }

  if (env.SDLC_RESUME_ON_START) {
    await workflow.recover();
  } else {
    console.warn("[api] SDLC_RESUME_ON_START=false — open Tasks are not resumed on boot");
  }

  const deployTicker = setInterval(() => {
    void workflow.pollDeployments().catch((e) => console.error("[api] deployment poll failed", e));
    void workflow.pollGitHubChecks().catch((e) => console.error("[api] github checks poll failed", e));
  }, DEPLOY_POLL_MS);

  const reconcileTicker = setInterval(() => {
    void workflow.reconcileActiveRuns().catch((e) => console.error("[api] reconciler failed", e));
    void workflow.preview.reconcilePreviews().catch((e) => console.error("[api] preview reconcile failed", e));
    void workflow.reconcileSandboxes().catch((e) => console.error("[api] sandbox reconcile failed", e));
  }, RECONCILE_INTERVAL_MS);

  const previewProxy = new PreviewProxy({
    resolvePreviewHost: (slug) => workflow.preview.resolvePreviewHost(slug),
    runTokenSecret: deps.runTokenSecret,
    controlPlaneUrl: env.CONTROL_PLANE_URL,
    hostConfig: workflow.preview.hostConfig,
  });

  const honoListener = getRequestListener(app.fetch);
  const server = http.createServer((req, res) => {
    if (previewProxy.extractSlug(req.headers.host)) {
      void previewProxy.handleHttp(req, res).catch((err) => {
        console.error("[api] preview proxy HTTP error:", err);
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Preview proxy error");
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      return;
    }
    return honoListener(req, res);
  });

  server.on("upgrade", (req, socket, head) => {
    void previewProxy
      .handleUpgrade(req, socket, head)
      .then((handled) => {
        if (!handled && !socket.destroyed) {
          socket.destroy();
        }
      })
      .catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
  });

  server.listen(env.PORT, () => {
    console.log(`[api] listening on http://localhost:${env.PORT} (${dbProjects.length} active project(s) in DB)`);
  });

  // GitHub connectivity checks run after the port is bound so a slow GitHub API
  // never fails the ALB health check during boot.
  void (async () => {
    for (const p of dbProjects) {
      try {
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
      } catch (err) {
        console.warn(`[api] [${p.slug}] GitHub startup check failed:`, err);
      }
    }
  })();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(deployTicker);
    clearInterval(reconcileTicker);
    server.close();
    void (async () => {
      try {
        await workflow.flushAllPendingStops();
        await workflow.sandboxManager.shutdown();
        await deps.executionPlane.onControlPlaneShutdown();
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

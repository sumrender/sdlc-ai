import http from "node:http";
import { getRequestListener } from "@hono/node-server";
import { count, inArray, isNull } from "drizzle-orm";
import { closeDb, runMigrations } from "./db/index.js";
import { agentRuns, e2eRuns, projects, taskPreviews, taskSandboxes, testRuns } from "./db/schema.js";
import type { DbScope } from "./db/tenant.js";
import { env } from "./env.js";
import { bus } from "./events/bus.js";
import { createDeps } from "./pipeline/deps.js";
import { isControlPlaneTestRunRef } from "./pipeline/github-checks.js";
import { WorkflowService } from "./pipeline/workflow.js";
import { PreviewProxy } from "./preview/proxy.js";
import { createApp } from "./routes/app.js";

const DEPLOY_POLL_MS = 5_000;
const RECONCILE_INTERVAL_MS = 10_000;

async function collectActiveExecutionRefs(dbScope: DbScope): Promise<Set<string>> {
  const [liveAgents, liveTests, livePreviews, liveSandboxes, liveE2eRuns] = await dbScope.system().query((tx) =>
    Promise.all([
      tx
        .select({ executionRef: agentRuns.executionRef })
        .from(agentRuns)
        .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
      tx
        .select({ executionRef: testRuns.executionRef })
        .from(testRuns)
        .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
      tx
        .select({ executionRef: taskPreviews.executionRef })
        .from(taskPreviews)
        .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"])),
      tx
        .select({ executionRef: taskSandboxes.executionRef })
        .from(taskSandboxes)
        .where(inArray(taskSandboxes.status, ["STARTING", "ACTIVE", "IDLE"])),
      tx
        .select({ executionRef: e2eRuns.executionRef })
        .from(e2eRuns)
        .where(inArray(e2eRuns.status, ["QUEUED", "RUNNING"])),
    ]),
  );

  const refs = new Set<string>();
  for (const row of [...liveAgents, ...liveTests, ...livePreviews, ...liveSandboxes, ...liveE2eRuns]) {
    if (row.executionRef && !isControlPlaneTestRunRef(row.executionRef)) {
      refs.add(row.executionRef);
    }
  }
  return refs;
}

async function main(): Promise<void> {
  const repoReconcile = await runMigrations();
  if (
    repoReconcile.projectReposInserted +
      repoReconcile.projectReposUpdated +
      repoReconcile.taskReposInserted +
      repoReconcile.taskReposUpdated >
    0
  ) {
    console.log(
      `[api] repo reconcile: project_repos +${repoReconcile.projectReposInserted}/~${repoReconcile.projectReposUpdated}, task_repos +${repoReconcile.taskReposInserted}/~${repoReconcile.taskReposUpdated}`,
    );
  }

  if (!env.SDLC_FAKES) {
    await bus.connect(env.DATABASE_URL);
  } else {
    console.warn("[api] SDLC_FAKES=true — ExecutionPlane, VCS, and deploy providers are in-memory fakes");
  }

  const deps = createDeps();
  deps.vault.validateConfigured();

  const workflow = new WorkflowService(deps);
  const app = createApp(workflow);

  const activeRefs = await collectActiveExecutionRefs(deps.dbScope);
  await deps.executionPlane.sweepOrphans(activeRefs).catch((err) => {
    console.warn("[api] startup sweepOrphans failed:", err);
  });

  const activeProjectCount = await deps.dbScope.system().query(async (tx) => {
    const [row] = await tx
      .select({ value: count() })
      .from(projects)
      .where(isNull(projects.archivedAt));
    return row?.value ?? 0;
  });

  const runtimeImg = await deps.executionPlane.checkRuntimeHealth();
  if (runtimeImg.ok) {
    console.log(`[api] execution plane ${deps.executionPlane.kind} runtime is healthy`);
  } else {
    console.warn(
      `[api] RUNTIME IMAGE WARNING (${env.RUNTIME_IMAGE}, ${deps.executionPlane.kind}) — ${runtimeImg.warning}`,
    );
  }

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

  let deployTicker: ReturnType<typeof setInterval> | null = null;
  let reconcileTicker: ReturnType<typeof setInterval> | null = null;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (deployTicker) clearInterval(deployTicker);
    if (reconcileTicker) clearInterval(reconcileTicker);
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

  // Bind HTTP listener BEFORE recovery spawns containers so workers can reach
  // `/internal/sandboxes/:id/spec` on their first attempt.
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(env.PORT, () => {
      server.off("error", onError);
      console.log(`[api] listening on http://localhost:${env.PORT} (${activeProjectCount} active project(s) in DB)`);
      resolve();
    });
  });

  if (env.SDLC_RESUME_ON_START) {
    await workflow.recover();
  } else {
    console.warn("[api] SDLC_RESUME_ON_START=false — open Tasks are not resumed on boot");
  }

  deployTicker = setInterval(() => {
    void workflow.pollDeployments().catch((e) => console.error("[api] deployment poll failed", e));
    void workflow.pollGitHubChecks().catch((e) => console.error("[api] github checks poll failed", e));
  }, DEPLOY_POLL_MS);

  reconcileTicker = setInterval(() => {
    void workflow.reconcileActiveRuns().catch((e) => console.error("[api] reconciler failed", e));
    void workflow.preview.reconcilePreviews().catch((e) => console.error("[api] preview reconcile failed", e));
    void workflow.e2e.reconcileRuns().catch((e) => console.error("[api] e2e reconcile failed", e));
    void workflow.reconcileSandboxes().catch((e) => console.error("[api] sandbox reconcile failed", e));
  }, RECONCILE_INTERVAL_MS);
}

main().catch((e) => {
  console.error("[api] fatal:", e);
  process.exit(1);
});

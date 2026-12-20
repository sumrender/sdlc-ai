import { Hono } from "hono";
import { assertApiAccess, getApiAuth } from "../auth/middleware.js";
import type { Deps } from "../pipeline/deps.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { streamArtifactResponse, streamReportFileResponse } from "./artifact-response.js";
import { createSseCloseLatch, keepSseAlive, streamSseResponse } from "./sse.js";

export function e2eRoutes(deps: Deps, workflow: WorkflowService) {
  const r = new Hono();

  r.get("/:id", async (c) => {
    const auth = getApiAuth(c, "read");
    const run = await workflow.e2e.getRun(auth.orgId, c.req.param("id"));
    assertApiAccess(auth, "read", run.projectId);
    return c.json(run);
  });

  r.post("/:id/cancel", async (c) => {
    const auth = getApiAuth(c, "write");
    const existing = await workflow.e2e.getRun(auth.orgId, c.req.param("id"));
    assertApiAccess(auth, "write", existing.projectId);
    return c.json(await workflow.e2e.cancelRun(auth.orgId, existing.id));
  });

  r.get("/:id/logs", async (c) => {
    const auth = getApiAuth(c, "read");
    const runId = c.req.param("id");
    const run = await workflow.e2e.getRun(auth.orgId, runId);
    assertApiAccess(auth, "read", run.projectId);

    const wantsStream =
      c.req.query("stream") === "1" ||
      c.req.query("stream") === "true" ||
      (c.req.header("accept") ?? "").includes("text/event-stream");

    if (!wantsStream) {
      const rawLines = Number(c.req.query("lines") ?? "200");
      const maxLines = Number.isFinite(rawLines) ? rawLines : 200;
      return c.json(await workflow.e2e.getLogsSnapshot(auth.orgId, run.id, maxLines));
    }

    return streamSseResponse(c, async (stream) => {
      let open = true;
      const latch = createSseCloseLatch();

      const snapshot = await workflow.e2e.getLogsSnapshot(auth.orgId, run.id, 1000);
      let lastSeq = -1;

      const finish = async (status: string) => {
        if (!open) return;
        open = false;
        unsubscribe();
        await stream.writeSSE({ event: "end", data: JSON.stringify({ runId: run.id, status }) }).catch(() => undefined);
        latch.close();
      };

      const unsubscribe = workflow.e2e.subscribeLogs(run.id, (ev) => {
        if (!open) return;
        if (ev.kind === "line") {
          if (ev.line.seq <= lastSeq) return;
          lastSeq = ev.line.seq;
          void stream.writeSSE({ event: "log", data: JSON.stringify(ev.line) }).catch(() => undefined);
        } else {
          void finish(ev.status);
        }
      });

      stream.onAbort(() => {
        open = false;
        unsubscribe();
        latch.close();
      });

      for (const line of snapshot.lines) {
        if (!open) return;
        if (line.seq <= lastSeq) continue;
        lastSeq = line.seq;
        await stream.writeSSE({ event: "log", data: JSON.stringify(line) }).catch(() => undefined);
      }

      const isTerminal =
        snapshot.status === "COMPLETED" ||
        snapshot.status === "FAILED" ||
        snapshot.status === "TIMED_OUT" ||
        snapshot.status === "CANCELLED";
      if (isTerminal) {
        await finish(snapshot.status);
        return;
      }

      await keepSseAlive(stream, () => open, { latch });
    });
  });

  r.get("/:id/artifacts/:artifactId/content", async (c) => {
    const auth = getApiAuth(c, "read");
    const runId = c.req.param("id");
    const artifactId = c.req.param("artifactId");
    const run = await workflow.e2e.getRun(auth.orgId, runId);
    assertApiAccess(auth, "read", run.projectId);

    const row = await workflow.e2e.getArtifactRow(auth.orgId, run.id, artifactId);
    return streamArtifactResponse(c, deps.artifacts, auth.orgId, row);
  });

  r.get("/:id/report/:filePath{.+}", async (c) => {
    const auth = getApiAuth(c, "read");
    const runId = c.req.param("id");
    const run = await workflow.e2e.getRun(auth.orgId, runId);
    assertApiAccess(auth, "read", run.projectId);

    return streamReportFileResponse(
      c,
      deps.artifacts,
      auth.orgId,
      `e2e-runs/${run.id}`,
      c.req.param("filePath"),
    );
  });

  return r;
}

import path from "node:path";
import { Readable } from "node:stream";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  AnswerQuestionSchema,
  CreatePreviewSessionSchema,
  CreateTaskSchema,
  DecideReviewSchema,
  DeleteTaskSchema,
  ExtendPreviewSchema,
  HumanReviewSchema,
  PauseTaskSchema,
  type PreviewLogLine,
  redactSecrets,
  ResumeTaskSchema,
  SendReviewBackSchema,
  StartPreviewSchema,
  SteerTaskSchema,
  UpdateReviewSchema,
} from "@sdlc-ai/shared";
import { CONTENT_TYPES, TenantArtifactStore } from "../artifacts/store.js";
import { getAuth } from "../auth/middleware.js";
import { artifacts, testRuns } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { Deps } from "../pipeline/deps.js";
import { isUuid, requireTask, toArtifactDto } from "../pipeline/tasks.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { parseBody } from "./body.js";

const SCRIPTABLE_MIME_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/xml",
  "text/xml",
]);

function sanitizeContentType(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return cleaned || fallback;
}

function sanitizeDownloadFilename(rawName: string): string {
  // Take the trailing path segment across both POSIX and Windows separators,
  // then strip quotes, semicolons, newlines, and control characters to block
  // Content-Disposition header injection.
  const base = rawName.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"'`;\\]/g, "")
    .trim();
  return cleaned || "artifact";
}

function sanitizeRelativeReportPath(raw: string): string {
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
    throw new HttpError(403, "Invalid report file path");
  }
  const segments = raw.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) {
    throw new HttpError(403, "Path traversal is forbidden");
  }
  return segments.join("/");
}

function toWebReadable(stream: NodeJS.ReadableStream): ReadableStream {
  if (stream instanceof Readable) {
    return Readable.toWeb(stream) as ReadableStream;
  }
  return new ReadableStream({
    start(controller) {
      stream.on("data", (chunk: Uint8Array | string) => {
        controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
  });
}

export function taskRoutes(deps: Deps, workflow: WorkflowService) {
  const r = new Hono();

  r.get("/", async (c) => {
    const auth = getAuth(c);
    return c.json(await workflow.listTasks(auth.orgId, c.req.query("projectId") || undefined));
  });

  r.post("/", async (c) => {
    const auth = getAuth(c);
    const input = await parseBody(c.req.raw, CreateTaskSchema);
    const task = await workflow.createTask(auth.orgId, input);
    return c.json(await workflow.boardTask(auth.orgId, task.id), 201);
  });

  r.get("/:id", async (c) => {
    const auth = getAuth(c);
    return c.json(await workflow.taskDetail(auth.orgId, c.req.param("id")));
  });

  r.post("/:id/start", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    await workflow.start(auth.orgId, id);
    return c.json(await workflow.boardTask(auth.orgId, id));
  });

  r.post("/:id/retry", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    await workflow.retry(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/retry-with-new-branch", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    await workflow.retryWithNewBranch(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/send-back", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    await workflow.sendBackToDevelopment(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/stop", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    await workflow.stop(auth.orgId, id);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/pause", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, PauseTaskSchema);
    await workflow.pauseTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/resume", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, ResumeTaskSchema);
    await workflow.resumeTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/steer", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, SteerTaskSchema);
    await workflow.steerTask(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.delete("/:id", async (c) => {
    const auth = getAuth(c);
    const input = await parseBody(c.req.raw, DeleteTaskSchema);
    const result = await workflow.deleteTask(auth.orgId, c.req.param("id"), input);
    return c.json(result);
  });

  r.post("/:id/questions/:questionId/answer", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, AnswerQuestionSchema);
    await workflow.answerQuestion(auth.orgId, id, c.req.param("questionId"), input.answer);
    return c.json(await workflow.boardTask(auth.orgId, id));
  });

  r.post("/:id/approvals/:approvalId/decide", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, HumanReviewSchema);
    await workflow.decideApproval(auth.orgId, id, c.req.param("approvalId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/human-review", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, HumanReviewSchema);
    await workflow.humanReviewAction(auth.orgId, id, input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/reviews/:reviewId/decision", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, DecideReviewSchema);
    await workflow.decideReview(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.patch("/:id/reviews/:reviewId", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, UpdateReviewSchema);
    await workflow.updateReview(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.post("/:id/reviews/:reviewId/send-back", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, SendReviewBackSchema);
    await workflow.sendReviewBackToDeveloper(auth.orgId, id, c.req.param("reviewId"), input);
    return c.json(await workflow.taskDetail(auth.orgId, id));
  });

  r.get("/:id/artifacts", async (c) => {
    const auth = getAuth(c);
    const taskId = c.req.param("id");
    const rows = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const task = await requireTask(auth.orgId, taskId, tx, deps.bus);
      return tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.orgId, auth.orgId), eq(artifacts.taskId, task.id)))
        .orderBy(asc(artifacts.createdAt));
    });
    return c.json(rows.map(toArtifactDto));
  });

  r.get("/:id/artifacts/:artifactId/content", async (c) => {
    const auth = getAuth(c);
    const taskId = c.req.param("id");
    const artifactId = c.req.param("artifactId");
    if (!isUuid(taskId) || !isUuid(artifactId)) {
      throw new HttpError(404, "Artifact not found");
    }

    const row = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, taskId), eq(artifacts.orgId, auth.orgId)))
        .limit(1);
      return found ?? null;
    });
    if (!row || row.taskId !== taskId || !row.storageKey.startsWith(`orgs/${auth.orgId}/`)) {
      throw new HttpError(404, "Artifact not found");
    }

    const tenantStore = TenantArtifactStore.forOrg(deps.artifacts, auth.orgId);
    const result = await tenantStore.getStream(row.storageKey);
    const ext = path.extname(row.name).toLowerCase();
    const contentType = sanitizeContentType(
      result.contentType ?? row.contentType,
      CONTENT_TYPES[ext] ?? "application/octet-stream",
    );
    const normalizedMime = (contentType.split(";")[0] ?? "").trim().toLowerCase();

    c.header("Content-Type", contentType);
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("X-Content-Type-Options", "nosniff");
    const size = result.sizeBytes ?? row.sizeBytes;
    if (size != null) c.header("Content-Length", String(size));
    if (c.req.query("download") === "1" || SCRIPTABLE_MIME_TYPES.has(normalizedMime)) {
      const safeName = sanitizeDownloadFilename(row.name);
      c.header("Content-Disposition", `attachment; filename="${safeName}"`);
    }
    return c.body(toWebReadable(result.stream));
  });

  r.get("/:id/test-runs/:testRunId/report/:filePath{.+}", async (c) => {
    const auth = getAuth(c);
    const taskId = c.req.param("id");
    const testRunId = c.req.param("testRunId");
    if (!isUuid(taskId) || !isUuid(testRunId)) {
      throw new HttpError(404, "Test Run not found");
    }

    const { task, run } = await deps.dbScope.forOrg(auth.orgId).query(async (tx) => {
      const foundTask = await requireTask(auth.orgId, taskId, tx, deps.bus);
      const [foundRun] = await tx
        .select({ id: testRuns.id })
        .from(testRuns)
        .where(and(eq(testRuns.id, testRunId), eq(testRuns.taskId, foundTask.id), eq(testRuns.orgId, auth.orgId)))
        .limit(1);
      return { task: foundTask, run: foundRun ?? null };
    });
    if (!run) throw new HttpError(404, "Test Run not found");

    const tenantStore = TenantArtifactStore.forOrg(deps.artifacts, auth.orgId);
    const relPath = sanitizeRelativeReportPath(c.req.param("filePath"));
    const candidates = [
      `tasks/${task.id}/runs/${run.id}/playwright-report/${relPath}`,
      `tasks/${task.id}/runs/${run.id}/${relPath}`,
    ];

    for (const key of candidates) {
      try {
        const result = await tenantStore.getStream(key);
        const ext = path.extname(relPath).toLowerCase();
        c.header(
          "Content-Type",
          sanitizeContentType(result.contentType, CONTENT_TYPES[ext] ?? "application/octet-stream"),
        );
        c.header("Content-Security-Policy", "sandbox allow-scripts");
        c.header("X-Content-Type-Options", "nosniff");
        if (result.sizeBytes != null) c.header("Content-Length", String(result.sizeBytes));
        return c.body(toWebReadable(result.stream));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) continue;
        throw err;
      }
    }
    throw new HttpError(404, "Report file not found");
  });

  r.get("/:id/preview", async (c) => {
    const auth = getAuth(c);
    const taskId = c.req.param("id");
    const task = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
    return c.json(await workflow.preview.getLatestForTask(auth.orgId, task.id));
  });

  r.post("/:id/preview/start", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, StartPreviewSchema);
    return c.json(await workflow.preview.startPreview(auth.orgId, id, input), 201);
  });

  r.post("/:id/preview/stop", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    return c.json(await workflow.preview.stopPreview(auth.orgId, id));
  });

  r.post("/:id/preview/extend", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, ExtendPreviewSchema);
    return c.json(await workflow.preview.extendPreview(auth.orgId, id, input.minutes));
  });

  r.post("/:id/preview/session", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    const input = await parseBody(c.req.raw, CreatePreviewSessionSchema);
    return c.json(await workflow.preview.createOpenSession(auth.orgId, id, input.target));
  });

  r.post("/:id/preview/promote", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    return c.json(await workflow.preview.promotePreview(auth.orgId, id));
  });

  r.post("/:id/preview/demote", async (c) => {
    const auth = getAuth(c);
    const id = c.req.param("id");
    return c.json(await workflow.preview.demotePreview(auth.orgId, id));
  });

  r.get("/:id/preview/logs", async (c) => {
    const auth = getAuth(c);
    const { preview, services, sidecars, secretValues } = await workflow.preview.getPreviewLogsContext(
      auth.orgId,
      c.req.param("id"),
    );
    if (!preview) {
      throw new HttpError(404, "No preview found for this task");
    }

    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let open = true;
      let flushingBuffered = true;
      let endRequested = false;
      const abortController = new AbortController();
      const pendingLive: PreviewLogLine[] = [];
      let resolveClosed: (() => void) | null = null;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });

      const writeLog = async (line: PreviewLogLine) => {
        if (!open) return;
        await stream.writeSSE({ event: "log", data: JSON.stringify(line) }).catch(() => undefined);
      };

      const finishStream = async () => {
        if (!open) return;
        open = false;
        abortController.abort();
        unsubscribe();
        await stream
          .writeSSE({
            event: "end",
            data: JSON.stringify({ previewId: preview.id, status: preview.status }),
          })
          .catch(() => undefined);
        resolveClosed?.();
      };

      const isTerminal = preview.status === "STOPPED" || preview.status === "FAILED";
      const buffered = workflow.preview.getBufferedServiceLogs(preview.id);
      const unsubscribe = workflow.preview.subscribeServiceLogs(
        preview.id,
        (line) => {
          if (!open) return;
          if (flushingBuffered) {
            pendingLive.push(line);
            return;
          }
          void writeLog(line);
        },
        () => {
          if (flushingBuffered) {
            endRequested = true;
            return;
          }
          void finishStream();
        },
      );

      stream.onAbort(() => {
        open = false;
        abortController.abort();
        unsubscribe();
        resolveClosed?.();
      });

      for (const line of buffered) {
        if (!open) return;
        await writeLog(line);
      }

      // Backfill service logs from CloudWatch when the API's in-memory buffer is empty
      // (e.g. after an API deploy/restart or buffer eviction), and fetch terminal sidecar logs.
      const snapshotServices = buffered.length === 0 ? services : [];
      const snapshotSidecars = isTerminal ? sidecars : [];
      if (
        preview.executionRef &&
        deps.executionPlane.readPreviewLogsSnapshot &&
        (snapshotServices.length > 0 || snapshotSidecars.length > 0)
      ) {
        const snapshot = await deps.executionPlane
          .readPreviewLogsSnapshot({
            runId: preview.id,
            executionRef: preview.executionRef,
            services: snapshotServices,
            sidecars: snapshotSidecars,
            signal: abortController.signal,
          })
          .catch(() => []);
        for (const entry of snapshot) {
          if (!open) return;
          await writeLog({
            service: redactSecrets(entry.service, secretValues),
            stream: entry.stream,
            line: redactSecrets(entry.line, secretValues),
            at: entry.at,
          });
        }
      }

      while (pendingLive.length > 0) {
        const batch = pendingLive.splice(0, pendingLive.length);
        for (const line of batch) {
          if (!open) return;
          await writeLog(line);
        }
      }
      flushingBuffered = false;

      if (!isTerminal && preview.executionRef && sidecars.length > 0 && deps.executionPlane.streamSidecarLogs) {
        void deps.executionPlane
          .streamSidecarLogs({
            runId: preview.id,
            executionRef: preview.executionRef,
            sidecars,
            signal: abortController.signal,
            onLine: (entry) => {
              void writeLog({
                service: redactSecrets(entry.service, secretValues),
                stream: entry.stream,
                line: redactSecrets(entry.line, secretValues),
                at: entry.at,
              });
            },
          })
          .catch(() => undefined);
      }

      if (isTerminal || endRequested) {
        await finishStream();
        return;
      }

      const KEEPALIVE_MS = 15_000;
      while (open) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closedPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, KEEPALIVE_MS);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (open) {
          await stream.writeSSE({ event: "ping", data: "" }).catch(() => undefined);
        }
      }
    });
  });

  return r;
}

import path from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { CONTENT_TYPES, TenantArtifactStore } from "../artifacts/store.js";
import { assertApiAccess, getApiAuth } from "../auth/middleware.js";
import { HttpError } from "../errors.js";
import type { Deps } from "../pipeline/deps.js";
import type { WorkflowService } from "../pipeline/workflow.js";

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
  const base = rawName.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\x00-\x1f\x7f"'`;\\]/g, "").trim();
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

    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let open = true;
      let resolveClosed: (() => void) | null = null;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });

      const snapshot = await workflow.e2e.getLogsSnapshot(auth.orgId, run.id, 1000);
      let lastSeq = -1;

      const finish = async (status: string) => {
        if (!open) return;
        open = false;
        unsubscribe();
        await stream.writeSSE({ event: "end", data: JSON.stringify({ runId: run.id, status }) }).catch(() => undefined);
        resolveClosed?.();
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
        resolveClosed?.();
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

  r.get("/:id/artifacts/:artifactId/content", async (c) => {
    const auth = getApiAuth(c, "read");
    const runId = c.req.param("id");
    const artifactId = c.req.param("artifactId");
    const run = await workflow.e2e.getRun(auth.orgId, runId);
    assertApiAccess(auth, "read", run.projectId);

    const row = await workflow.e2e.getArtifactRow(auth.orgId, run.id, artifactId);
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

  r.get("/:id/report/:filePath{.+}", async (c) => {
    const auth = getApiAuth(c, "read");
    const runId = c.req.param("id");
    const run = await workflow.e2e.getRun(auth.orgId, runId);
    assertApiAccess(auth, "read", run.projectId);

    const tenantStore = TenantArtifactStore.forOrg(deps.artifacts, auth.orgId);
    const relPath = sanitizeRelativeReportPath(c.req.param("filePath"));
    const candidates = [
      `e2e-runs/${run.id}/playwright-report/${relPath}`,
      `e2e-runs/${run.id}/${relPath}`,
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

  return r;
}

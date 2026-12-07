import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { type PreviewLogLine, redactSecrets } from "@sdlc-ai/shared";
import type { TaskPreviewRow } from "../db/schema.js";
import type { Deps } from "../pipeline/deps.js";
import type { WorkflowService } from "../pipeline/workflow.js";

export interface PreviewLogsContext {
  preview: TaskPreviewRow;
  services: string[];
  sidecars: string[];
  secretValues: string[];
}

export function streamPreviewLogsResponse(
  c: Context,
  deps: Deps,
  workflow: WorkflowService,
  ctx: PreviewLogsContext,
) {
  const { preview, services, sidecars, secretValues } = ctx;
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
}

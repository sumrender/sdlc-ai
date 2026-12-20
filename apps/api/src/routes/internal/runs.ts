import { Hono } from "hono";
import { z } from "zod";
import {
  ArtifactTypeSchema,
  redactSecrets,
  WorkerChatBatchSchema,
  WorkerCompletePayloadSchema,
  WorkerLogBatchSchema,
  WorkerStateReportSchema,
  type ArtifactType,
  type RunSpec,
  type WorkerChatBatch,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
  type WorkerStateReport,
} from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../../artifacts/store.js";
import { HttpError } from "../../errors.js";
import type { RunTokenSecret } from "../../execution/run-tokens.js";
import type { ArtifactStore } from "../../ports.js";
import type { RunLiveness } from "../../security/run-liveness.js";
import { readBodyWithLimit } from "../body.js";
import {
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_MAX_CONTROL_JSON_BYTES,
  DEFAULT_MAX_WORKER_BATCH_BYTES,
  DEFAULT_RUN_COMPLETION_GRACE_MS,
  jsonWithStatus,
  readLimitedJson,
  rejectIfRunInactive,
  verifyBearer,
} from "./shared.js";

export interface RecordArtifactInput {
  runId: string;
  taskId: string;
  projectId: string;
  stageId: string;
  runScope?: "task" | "e2e";
  type: ArtifactType;
  name: string;
  storageKey: string;
  contentType: string;
  sizeBytes: number;
}

export interface InternalRunsDeps {
  runTokenSecret: RunTokenSecret;
  artifacts: ArtifactStore;
  getRunSpec(runId: string): Promise<RunSpec | null>;
  getSecretsForRun?(orgId: string, projectId: string, runId: string): Promise<readonly string[]>;
  onLogs(runId: string, batch: WorkerLogBatch): Promise<void>;
  onChat?(runId: string, batch: WorkerChatBatch): Promise<void>;
  recordArtifact(input: RecordArtifactInput & { orgId: string }): Promise<void>;
  onComplete(runId: string, payload: WorkerCompletePayload): Promise<void>;
  getRunControl?(runId: string): Promise<WorkerControlResponse | null>;
  onRunState?(runId: string, report: WorkerStateReport): Promise<void>;
  /**
   * Run-liveness probe. When provided, run tokens of runs that are no longer
   * active are rejected for /spec, the git/LLM/MCP proxies and (after a short
   * grace) artifact uploads, instead of staying valid until `exp`.
   */
  getRunLiveness?(runId: string): Promise<RunLiveness>;
  /** Grace window after a run ends during which final artifact uploads are still accepted. */
  runCompletionGraceMs?: number;
  maxArtifactBytes?: number;
  maxWorkerBatchBytes?: number;
  onPreviewReady?(runId: string, payload: { targetPort: number; bridgePort: number }): Promise<void>;
}

const JsonArtifactUploadSchema = z
  .object({
    type: ArtifactTypeSchema,
    name: z.string().min(1),
    contentType: z.string().min(1).default("application/octet-stream"),
    content: z.string().optional(),
    dataBase64: z.string().optional(),
  })
  .refine((v) => v.content !== undefined || v.dataBase64 !== undefined, {
    message: "Either content or dataBase64 is required",
  });

const PreviewReadyBodySchema = z.object({
  targetPort: z.number().int().min(1).max(65535),
  bridgePort: z.number().int().min(1).max(65535),
});

function sanitizeArtifactName(rawName: string): string {
  if (
    !rawName ||
    rawName.includes("\0") ||
    rawName.includes("\\") ||
    rawName.startsWith("/") ||
    /^[A-Za-z]:/.test(rawName)
  ) {
    throw new HttpError(400, `Invalid artifact name "${rawName}"`);
  }
  const segments = rawName.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..") || segments[0] === ".meta") {
    throw new HttpError(400, `Unsafe artifact name "${rawName}"`);
  }
  return segments.join("/");
}

function decodeHeaderComponent(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function createInternalRunsRouter(deps: InternalRunsDeps): Hono {
  const router = new Hono();
  const maxArtifactBytes = deps.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxWorkerBatchBytes = deps.maxWorkerBatchBytes ?? DEFAULT_MAX_WORKER_BATCH_BYTES;
  const runCompletionGraceMs = deps.runCompletionGraceMs ?? DEFAULT_RUN_COMPLETION_GRACE_MS;

  // ---- GET /internal/runs/:runId/spec ---------------------------------------
  router.get("/internal/runs/:runId/spec", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("spec")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    // The spec carries resolvedSecrets: never hand it out for a finished run.
    const inactive = await rejectIfRunInactive(deps.getRunLiveness, runId);
    if (inactive) return inactive;

    const spec = await deps.getRunSpec(runId);
    if (!spec) {
      return c.json({ error: "RunSpec not found" }, 404);
    }
    return c.json(spec, 200);
  });

  // ---- POST /internal/runs/:runId/logs --------------------------------------
  router.post("/internal/runs/:runId/logs", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("logs")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, maxWorkerBatchBytes);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerLogBatchSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Log batch runId mismatch" }, 400);
    }

    const runSecrets = (await deps.getSecretsForRun?.(auth.claims.orgId, auth.claims.projectId, runId)) ?? [];
    const redactList = [auth.token, ...runSecrets];
    const redactedBatch: WorkerLogBatch = {
      runId: parsed.data.runId,
      entries: parsed.data.entries.map((entry) => ({
        ...entry,
        ...(entry.source ? { source: redactSecrets(entry.source, redactList) } : {}),
        line: redactSecrets(entry.line, redactList),
      })),
    };

    await deps.onLogs(runId, redactedBatch);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/chat --------------------------------------
  router.post("/internal/runs/:runId/chat", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("logs")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, maxWorkerBatchBytes);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerChatBatchSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Chat batch runId mismatch" }, 400);
    }

    const runSecrets = (await deps.getSecretsForRun?.(auth.claims.orgId, auth.claims.projectId, runId)) ?? [];
    const redactList = [auth.token, ...runSecrets];
    const redactUnknown = (val: unknown): unknown => {
      if (typeof val === "string") return redactSecrets(val, redactList);
      if (Array.isArray(val)) return val.map(redactUnknown);
      if (val !== null && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = redactUnknown(v);
        }
        return out;
      }
      return val;
    };

    const redactedBatch: WorkerChatBatch = {
      runId: parsed.data.runId,
      events: parsed.data.events.map((ev) => ({
        ...ev,
        text: redactSecrets(ev.text, redactList),
        ...(ev.toolOutput !== undefined
          ? { toolOutput: ev.toolOutput === null ? null : redactSecrets(ev.toolOutput, redactList) }
          : {}),
        ...(ev.toolInput !== undefined
          ? {
              toolInput:
                ev.toolInput === null
                  ? null
                  : (redactUnknown(ev.toolInput) as Record<string, unknown>),
            }
          : {}),
      })),
    };

    await deps.onChat?.(runId, redactedBatch);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/artifacts ---------------------------------
  router.post("/internal/runs/:runId/artifacts", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("artifacts")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    // Allow a short grace after the run ends so a final upload racing
    // completion/cancellation is not lost; afterwards the token is dead.
    const inactive = await rejectIfRunInactive(deps.getRunLiveness, runId, runCompletionGraceMs);
    if (inactive) return inactive;

    const reqContentType = (c.req.header("content-type") ?? "").toLowerCase();
    let artifactType: ArtifactType;
    let artifactName: string;
    let artifactContentType = "application/octet-stream";
    let bodyBuffer: Buffer;

    try {
      if (reqContentType.includes("multipart/form-data")) {
        // Buffer under the cap first: formData() itself would read an unbounded body.
        const rawForm = await readBodyWithLimit(c.req.raw, maxArtifactBytes);
        const form = await new Response(new Uint8Array(rawForm), {
          headers: { "content-type": c.req.header("content-type") ?? "" },
        }).formData();
        const fileField = form.get("file");
        if (!fileField || typeof fileField === "string") {
          return c.json({ error: 'Multipart upload requires a "file" field' }, 400);
        }

        const formType = form.get("type");
        const rawType = (typeof formType === "string" ? formType : undefined) ?? c.req.header("x-artifact-type");
        const parsedType = ArtifactTypeSchema.safeParse(rawType);
        if (!parsedType.success) {
          return c.json({ error: "Invalid or missing artifact type" }, 400);
        }

        const maybeNamed = "name" in fileField && typeof fileField.name === "string" ? fileField.name : undefined;
        const formName = form.get("name");
        const rawName =
          (typeof formName === "string" ? formName : undefined) ??
          decodeHeaderComponent(c.req.header("x-artifact-name")) ??
          maybeNamed;
        if (!rawName) {
          return c.json({ error: "Missing artifact name" }, 400);
        }

        const formCt = form.get("contentType");
        artifactContentType =
          (typeof formCt === "string" && formCt.trim().length > 0 ? formCt.trim() : undefined) ??
          (fileField.type && fileField.type.trim().length > 0 ? fileField.type : undefined) ??
          "application/octet-stream";
        artifactType = parsedType.data;
        artifactName = sanitizeArtifactName(rawName);
        bodyBuffer = Buffer.from(await fileField.arrayBuffer());
      } else if (reqContentType.includes("application/json")) {
        const jsonBody = await readLimitedJson(c, maxArtifactBytes, "Invalid JSON artifact payload");
        if (!jsonBody.ok) return jsonBody.response;
        const parsed = JsonArtifactUploadSchema.safeParse(jsonBody.value);
        if (!parsed.success) {
          return c.json({ error: parsed.error.message }, 400);
        }
        artifactType = parsed.data.type;
        artifactName = sanitizeArtifactName(parsed.data.name);
        artifactContentType = parsed.data.contentType;
        bodyBuffer =
          parsed.data.dataBase64 !== undefined
            ? Buffer.from(parsed.data.dataBase64, "base64")
            : Buffer.from(parsed.data.content ?? "", "utf8");
      } else {
        const rawType = c.req.header("x-artifact-type") ?? c.req.query("type");
        const parsedType = ArtifactTypeSchema.safeParse(rawType);
        if (!parsedType.success) {
          return c.json({ error: "Invalid or missing X-Artifact-Type header" }, 400);
        }
        const rawName = decodeHeaderComponent(c.req.header("x-artifact-name")) ?? c.req.query("name");
        if (!rawName) {
          return c.json({ error: "Missing X-Artifact-Name header" }, 400);
        }
        artifactType = parsedType.data;
        artifactName = sanitizeArtifactName(rawName);
        artifactContentType = c.req.header("content-type")?.trim() || "application/octet-stream";
        bodyBuffer = await readBodyWithLimit(c.req.raw, maxArtifactBytes);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonWithStatus({ error: err.message }, err.status);
      }
      throw err;
    }

    const storageKey =
      auth.claims.runScope === "e2e"
        ? `e2e-runs/${runId}/${artifactName}`
        : `tasks/${auth.claims.taskId}/runs/${runId}/${artifactName}`;
    const stored = await TenantArtifactStore.forOrg(deps.artifacts, auth.claims.orgId).put(
      storageKey,
      bodyBuffer,
      artifactContentType,
    );

    await deps.recordArtifact({
      orgId: auth.claims.orgId,
      runId,
      taskId: auth.claims.taskId,
      projectId: auth.claims.projectId,
      stageId: auth.claims.stageId,
      runScope: auth.claims.runScope,
      type: artifactType,
      name: artifactName,
      storageKey: stored.storageKey,
      contentType: stored.contentType,
      sizeBytes: stored.sizeBytes,
    });

    return c.json(
      {
        type: artifactType,
        name: artifactName,
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      },
      201,
    );
  });

  // ---- POST /internal/runs/:runId/complete ----------------------------------
  router.post("/internal/runs/:runId/complete", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("complete")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerCompletePayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "Completion payload runId mismatch" }, 400);
    }

    await deps.onComplete(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  // ---- POST /internal/runs/:runId/preview-ready -----------------------------
  router.post("/internal/runs/:runId/preview-ready", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("preview")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = PreviewReadyBodySchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }

    await deps.onPreviewReady?.(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  // ---- GET /internal/runs/:runId/control ------------------------------------
  router.get("/internal/runs/:runId/control", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("control")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    if (!deps.getRunControl) {
      return c.json({ controlState: "RUNNING", commands: [] }, 200);
    }
    const control = await deps.getRunControl(runId);
    if (!control) {
      return c.json({ error: "Agent run not found" }, 404);
    }
    return c.json(control, 200);
  });

  // ---- POST /internal/runs/:runId/state -------------------------------------
  router.post("/internal/runs/:runId/state", async (c) => {
    const auth = verifyBearer(c, deps.runTokenSecret);
    if (auth instanceof Response) return auth;

    const runId = c.req.param("runId");
    if (auth.claims.runId !== runId || !auth.claims.scopes.includes("control")) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const jsonBody = await readLimitedJson(c, DEFAULT_MAX_CONTROL_JSON_BYTES);
    if (!jsonBody.ok) return jsonBody.response;
    const rawJson = jsonBody.value;

    const parsed = WorkerStateReportSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ error: parsed.error.message }, 400);
    }
    if (parsed.data.runId !== runId) {
      return c.json({ error: "State report runId mismatch" }, 400);
    }

    await deps.onRunState?.(runId, parsed.data);
    return c.json({ ok: true }, 200);
  });

  return router;
}

import path from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { CONTENT_TYPES, TenantArtifactStore, type ArtifactStore } from "../artifacts/store.js";
import { HttpError } from "../errors.js";

export const SCRIPTABLE_MIME_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/xml",
  "text/xml",
]);

export function sanitizeContentType(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return cleaned || fallback;
}

export function sanitizeDownloadFilename(rawName: string): string {
  // Take the trailing path segment across both POSIX and Windows separators,
  // then strip quotes, semicolons, newlines, and control characters to block
  // Content-Disposition header injection.
  const base = rawName.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\x00-\x1f\x7f"'`;\\]/g, "").trim();
  return cleaned || "artifact";
}

export function sanitizeRelativeReportPath(raw: string): string {
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
    throw new HttpError(403, "Invalid report file path");
  }
  const segments = raw.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) {
    throw new HttpError(403, "Path traversal is forbidden");
  }
  return segments.join("/");
}

export function toWebReadable(stream: NodeJS.ReadableStream): ReadableStream {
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

export interface ArtifactStreamDescriptor {
  name: string;
  storageKey: string;
  contentType?: string | null;
  sizeBytes?: number | null;
}

export async function streamArtifactResponse(
  c: Context,
  artifactsStore: ArtifactStore,
  orgId: string,
  artifact: ArtifactStreamDescriptor,
): Promise<Response> {
  const tenantStore = TenantArtifactStore.forOrg(artifactsStore, orgId);
  const result = await tenantStore.getStream(artifact.storageKey);
  const ext = path.extname(artifact.name).toLowerCase();
  const contentType = sanitizeContentType(
    result.contentType ?? artifact.contentType,
    CONTENT_TYPES[ext] ?? "application/octet-stream",
  );
  const normalizedMime = (contentType.split(";")[0] ?? "").trim().toLowerCase();

  c.header("Content-Type", contentType);
  c.header("Content-Security-Policy", "default-src 'none'; sandbox");
  c.header("X-Content-Type-Options", "nosniff");
  const size = result.sizeBytes ?? artifact.sizeBytes;
  if (size != null) c.header("Content-Length", String(size));
  if (c.req.query("download") === "1" || SCRIPTABLE_MIME_TYPES.has(normalizedMime)) {
    const safeName = sanitizeDownloadFilename(artifact.name);
    c.header("Content-Disposition", `attachment; filename="${safeName}"`);
  }
  return c.body(toWebReadable(result.stream));
}

export async function streamReportFileResponse(
  c: Context,
  artifactsStore: ArtifactStore,
  orgId: string,
  runPrefix: string,
  rawFilePath: string,
): Promise<Response> {
  const tenantStore = TenantArtifactStore.forOrg(artifactsStore, orgId);
  const relPath = sanitizeRelativeReportPath(rawFilePath);
  const normalizedPrefix = runPrefix.replace(/\/+$/, "");
  const candidates = [
    `${normalizedPrefix}/playwright-report/${relPath}`,
    `${normalizedPrefix}/${relPath}`,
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
}

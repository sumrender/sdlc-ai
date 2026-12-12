import type { ZodType, ZodTypeDef } from "zod";
import { HttpError } from "../errors.js";

/** Default cap for JSON API request bodies (overridable via `MAX_REQUEST_BODY_BYTES`). */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export function bodyTooLargeError(maxBytes: number): HttpError {
  return new HttpError(413, `Request body exceeds ${maxBytes} byte limit`, "PAYLOAD_TOO_LARGE");
}

/**
 * Reads a request body into memory while enforcing `maxBytes`: rejects early on
 * a declared `Content-Length` and aborts mid-stream once the cap is crossed.
 */
export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Buffer> {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw bodyTooLargeError(maxBytes);
    }
  }

  if (!request.body) {
    return Buffer.alloc(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw bodyTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

function resolveDefaultMaxBytes(): number {
  const raw = Number(process.env.MAX_REQUEST_BODY_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_MAX_REQUEST_BODY_BYTES;
}

export async function readJson(request: Request, maxBytes: number = resolveDefaultMaxBytes()): Promise<unknown> {
  const text = (await readBodyWithLimit(request, maxBytes)).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

export async function parseBody<T>(
  request: Request,
  schema: ZodType<T, ZodTypeDef, unknown>,
  maxBytes?: number,
): Promise<T> {
  const result = schema.safeParse(await readJson(request, maxBytes));
  if (!result.success) {
    throw new HttpError(
      400,
      result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  }
  return result.data;
}

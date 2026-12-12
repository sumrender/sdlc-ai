import type { Context, MiddlewareHandler } from "hono";

export interface BodyLimitOptions {
  /** Returns the byte cap for this request, or `null` to skip enforcement (route enforces its own cap). */
  resolveMaxBytes(c: Context): number | null;
}

const BODYLESS_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function tooLarge(c: Context, maxBytes: number): Response {
  // Ask the client/proxy to drop the connection instead of streaming the rest of an oversized body.
  c.header("Connection", "close");
  return c.json({ error: `Request body exceeds ${maxBytes} byte limit`, code: "PAYLOAD_TOO_LARGE" }, 413);
}

/**
 * Caps request bodies. A declared `Content-Length` over the cap is rejected
 * before any byte is read; bodies without a trustworthy length (chunked) are
 * counted while streaming and rejected as soon as they cross the cap, so at
 * most `maxBytes` is ever buffered.
 */
export function bodyLimit(options: BodyLimitOptions): MiddlewareHandler {
  return async (c, next) => {
    const maxBytes = options.resolveMaxBytes(c);
    if (maxBytes === null || BODYLESS_METHODS.has(c.req.method.toUpperCase()) || !c.req.raw.body) {
      return next();
    }

    const headers = c.req.raw.headers;
    const rawLength = headers.get("content-length");
    if (rawLength !== null && !headers.has("transfer-encoding")) {
      const declared = Number(rawLength);
      if (!Number.isFinite(declared) || declared < 0) {
        return c.json({ error: "Invalid Content-Length header" }, 400);
      }
      if (declared > maxBytes) {
        return tooLarge(c, maxBytes);
      }
      // The HTTP parser enforces Content-Length framing, so the body cannot exceed `declared`.
      return next();
    }

    const reader = c.req.raw.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return tooLarge(c, maxBytes);
      }
      chunks.push(value);
    }

    const buffered = Buffer.concat(chunks, total);
    c.req.raw = new Request(c.req.raw, {
      body: new Uint8Array(buffered),
    });
    return next();
  };
}

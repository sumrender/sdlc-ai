import type dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { pipeline, Readable, type Transform } from "node:stream";
import zlib from "node:zlib";
import {
  resolveSafeOutboundTarget,
  type OutboundResolvedAddress,
  type OutboundUrlOptions,
  type SafeOutboundTarget,
} from "./outbound-url.js";

export interface SafeFetchInit {
  method?: string;
  headers?: Headers | Record<string, string>;
  body?: Uint8Array | string | null;
  signal?: AbortSignal | null;
}

export interface SafeFetchOptions extends OutboundUrlOptions {
  /**
   * Test seam: replaces the pinned transport with a `fetch`-compatible stub.
   * The URL is still validated first. Never set this in production wiring —
   * a plain `fetch` re-resolves DNS and loses the address pin.
   */
  fetchImpl?: typeof fetch;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const SUPPORTED_ENCODINGS = ["gzip", "deflate", "br"] as const;

/**
 * Builds a `net`/`tls` compatible `lookup` that never touches DNS: it only
 * ever answers with the addresses that were validated up front, so the socket
 * cannot be steered to a different (e.g. rebinding-swapped) address.
 */
export function createPinnedLookup(addresses: readonly OutboundResolvedAddress[]): net.LookupFunction {
  return (_hostname, options, callback) => {
    const wantedFamily = options.family === 4 || options.family === 6 ? options.family : 0;
    const matching = wantedFamily === 0 ? addresses : addresses.filter((a) => a.family === wantedFamily);
    const usable = matching.length > 0 ? matching : addresses;
    const first = usable[0];
    if (!first) {
      const err: NodeJS.ErrnoException = new Error("No validated address available for outbound connection");
      err.code = "ENOTFOUND";
      callback(err, "", 0);
      return;
    }
    if (options.all === true) {
      const all: dns.LookupAddress[] = usable.map((a) => ({ address: a.address, family: a.family }));
      callback(null, all);
      return;
    }
    callback(null, first.address, first.family);
  };
}

function negotiateAcceptEncoding(requested: string | null): string {
  if (requested === null) return SUPPORTED_ENCODINGS.join(", ");
  const supported = new Set<string>([...SUPPORTED_ENCODINGS, "identity"]);
  const kept = requested
    .split(",")
    .map((part) => part.trim())
    .filter((part) => supported.has((part.split(";")[0] ?? "").trim().toLowerCase()));
  return kept.length > 0 ? kept.join(", ") : "identity";
}

function createDecoder(encoding: string): Transform | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      // SYNC_FLUSH on finish tolerates streams the upstream cut short (SSE).
      return zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    case "deflate":
      return zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    case "br":
      return zlib.createBrotliDecompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
        finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
      });
    default:
      return null;
  }
}

function toResponseHeaders(rawHeaders: readonly string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (name === undefined || value === undefined) continue;
    try {
      headers.append(name, value);
    } catch {
      // Skip header names/values the Fetch `Headers` class refuses.
    }
  }
  return headers;
}

function pinnedRequest(target: SafeOutboundTarget, init: SafeFetchInit): Promise<Response> {
  const { url } = target;
  const isHttps = url.protocol === "https:";
  const method = (init.method ?? "GET").toUpperCase();

  const requestHeaders = new Headers(init.headers);
  // Framing and Host are derived from the validated URL and the actual body.
  requestHeaders.delete("host");
  requestHeaders.delete("content-length");
  requestHeaders.delete("transfer-encoding");
  requestHeaders.delete("connection");
  requestHeaders.set("accept-encoding", negotiateAcceptEncoding(requestHeaders.get("accept-encoding")));
  const headerRecord: Record<string, string> = {};
  requestHeaders.forEach((value, key) => {
    headerRecord[key] = value;
  });

  const body =
    init.body === undefined || init.body === null
      ? null
      : typeof init.body === "string"
        ? Buffer.from(init.body, "utf8")
        : Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);

  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted"));
      return;
    }

    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      // `hostname` stays the validated name so Host and TLS SNI/certificate
      // checks are unchanged; only the address it maps to is pinned.
      hostname: target.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: headerRecord,
      // One connection per request: a pooled socket could otherwise be reused
      // across requests that were validated under different policies.
      agent: false,
      lookup: createPinnedLookup(target.addresses),
      ...(signal ? { signal } : {}),
    };

    const req = (isHttps ? https : http).request(requestOptions);
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.once("error", fail);
    req.once("response", (res) => {
      const status = res.statusCode ?? 0;

      if (REDIRECT_STATUSES.has(status)) {
        res.destroy();
        fail(new Error(`Outbound request was redirected (HTTP ${status}); redirects are not followed`));
        return;
      }

      const headers = toResponseHeaders(res.rawHeaders);
      const statusText = res.statusMessage ?? "";

      if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
        res.resume();
        try {
          settled = true;
          resolve(new Response(null, { status, statusText, headers }));
        } catch (err) {
          settled = false;
          fail(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }

      const encodings = (headers.get("content-encoding") ?? "")
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.length > 0 && e !== "identity");

      let bodyStream: Readable = res;
      // Encodings are listed in the order applied, so decode in reverse.
      for (const encoding of [...encodings].reverse()) {
        const decoder = createDecoder(encoding);
        if (!decoder) {
          res.destroy();
          fail(new Error(`Unsupported upstream Content-Encoding "${encoding}"`));
          return;
        }
        const source = bodyStream;
        bodyStream = pipeline(source, decoder, () => {
          // Errors surface on the returned stream itself.
        });
      }
      if (encodings.length > 0) {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }

      try {
        const webBody = Readable.toWeb(bodyStream) as unknown as ReadableStream<Uint8Array>;
        settled = true;
        resolve(new Response(webBody, { status, statusText, headers }));
      } catch (err) {
        settled = false;
        res.destroy();
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (body && method !== "GET" && method !== "HEAD") {
      req.end(body);
    } else {
      req.end();
    }
  });
}

/**
 * `fetch` replacement for requests to tenant-controlled URLs.
 *
 * Resolves and validates the hostname once, then connects ONLY to the
 * validated address (closing the DNS-rebinding window between the SSRF check
 * and the request) while keeping the original Host header and TLS server name.
 * Redirects are never followed. Throws `HttpError` (400/403) when the target
 * is not an allowed outbound destination.
 */
export async function safeFetch(
  rawUrl: string,
  init: SafeFetchInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const { fetchImpl, ...urlOptions } = options;
  const target = await resolveSafeOutboundTarget(rawUrl, urlOptions);

  if (fetchImpl) {
    return fetchImpl(rawUrl, {
      method: init.method,
      headers: init.headers,
      body: typeof init.body === "string" ? init.body : init.body ? new Uint8Array(init.body) : undefined,
      redirect: "error",
      signal: init.signal ?? undefined,
    });
  }

  return pinnedRequest(target, init);
}

// Zero-dependency production server for the TanStack Start web app.
// Serves the static client bundle and delegates every other request to the
// SSR handler emitted by `vite build` (dist/server/server.js).
import { createHash } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.join(__dirname, "dist", "client");
const HOST = "0.0.0.0";
const PORT = Number(process.env.PORT ?? 3999);

const MIME_TYPES = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

// ---------------------------------------------------------------------------
// Security headers
// ---------------------------------------------------------------------------

/**
 * Sent on every response. HSTS is added per request, only when the request
 * reached the load balancer over HTTPS. `includeSubDomains` is deliberately
 * left out: preview environments live on sibling/sub domains this server
 * knows nothing about.
 */
const BASE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy":
    "accelerometer=(), browsing-topics=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()",
};
const HSTS_VALUE = "max-age=31536000";

/**
 * Directives that cannot break rendering (the app has no plugins, no <base>,
 * no cross-origin form posts and must never be framed). They are always
 * enforced on HTML responses, independently of WEB_CSP_MODE.
 */
const CSP_ALWAYS_ENFORCED = "base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * WEB_CSP_MODE controls the full policy (script/style/connect/frame/...):
 *   report-only (default)  sent as Content-Security-Policy-Report-Only
 *   enforce                sent as Content-Security-Policy
 *   off                    only CSP_ALWAYS_ENFORCED is sent
 * It defaults to report-only because the full policy has not been exercised
 * in a real browser yet; a policy that blocks hydration is worse than none.
 * Flip to `enforce` once the browser console shows no violations.
 */
const CSP_MODE = (() => {
  const raw = (process.env.WEB_CSP_MODE ?? "report-only").trim().toLowerCase();
  if (raw === "enforce" || raw === "off" || raw === "report-only") return raw;
  console.warn(`[web] unknown WEB_CSP_MODE "${raw}", using report-only`);
  return "report-only";
})();

/** Extra space-separated CSP sources from the environment, dropping anything that could break out of the directive. */
function extraSources(name) {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(/\s+/)
    .filter((token) => token.length > 0 && /^[A-Za-z0-9:/.*'_-]+$/.test(token));
}

// Only needed when the API is served from another origin (VITE_BE_ORIGIN set
// to an absolute URL at build time). In production /api is same-origin.
const CSP_EXTRA_CONNECT = extraSources("WEB_CSP_CONNECT_SRC");
const CSP_EXTRA_FRAME = extraSources("WEB_CSP_FRAME_SRC");
const CSP_EXTRA_IMG = extraSources("WEB_CSP_IMG_SRC");

const INLINE_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const NON_EXECUTABLE_SCRIPT_TYPE_RE = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/template|importmap)/i;

/**
 * The SSR document carries inline scripts whose content differs per route
 * (router hydration payload, scroll restoration), so a static allow-list is
 * impossible. Each inline script in the exact HTML being sent is allowed by
 * its SHA-256 instead; nothing else inline may run.
 */
function inlineScriptHashes(html) {
  const hashes = new Set();
  for (const match of html.matchAll(INLINE_SCRIPT_RE)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (NON_EXECUTABLE_SCRIPT_TYPE_RE.test(attrs)) continue;
    if (body.length === 0) continue;
    hashes.add(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return [...hashes];
}

function buildContentSecurityPolicy(html) {
  const directives = [
    "default-src 'self'",
    ["script-src 'self'", ...inlineScriptHashes(html)].join(" "),
    // React serialises `style={{...}}` as style attributes in the SSR HTML.
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    // GitHub avatars and images inside rendered Markdown come from arbitrary HTTPS hosts.
    ["img-src 'self' data: blob: https:", ...CSP_EXTRA_IMG].join(" "),
    "media-src 'self' blob:",
    // fetch + EventSource to the same-origin API.
    ["connect-src 'self'", ...CSP_EXTRA_CONNECT].join(" "),
    // Playwright report iframes are served by the same-origin API. Previews open in a new tab, not a frame.
    ["frame-src 'self'", ...CSP_EXTRA_FRAME].join(" "),
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    CSP_ALWAYS_ENFORCED,
  ];
  return directives.join("; ");
}

function isHttpsRequest(req) {
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim().toLowerCase();
  if (proto) return proto === "https";
  return Boolean(req.socket.encrypted);
}

/** Headers for every response; set before routing so error paths carry them too. */
function applySecurityHeaders(req, res) {
  for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
  if (isHttpsRequest(req)) {
    res.setHeader("strict-transport-security", HSTS_VALUE);
  }
}

/** CSP for an HTML document. `html` is the exact body being sent. */
function applyHtmlSecurityHeaders(res, html) {
  if (CSP_MODE === "enforce") {
    res.setHeader("content-security-policy", buildContentSecurityPolicy(html));
    return;
  }
  res.setHeader("content-security-policy", CSP_ALWAYS_ENFORCED);
  if (CSP_MODE === "report-only") {
    res.setHeader("content-security-policy-report-only", buildContentSecurityPolicy(html));
  }
}

// ---------------------------------------------------------------------------

let ssrHandlerPromise = null;

function getSsrHandler() {
  if (!ssrHandlerPromise) {
    ssrHandlerPromise = import("./dist/server/server.js")
      .then((mod) => mod.default)
      .catch((err) => {
        // Do not cache the failure: the next request retries the import.
        ssrHandlerPromise = null;
        throw err;
      });
  }
  return ssrHandlerPromise;
}

/**
 * Streams `readable` into the response. A source error (a file removed or
 * replaced mid-read during a deploy, an SSR stream failure) or a client that
 * disconnects must end this response only; without a listener the stream's
 * `error` event is an uncaught exception that takes the whole process down.
 */
function streamToResponse(readable, res, label) {
  pipeline(readable, res, (err) => {
    if (!err) return;
    // The client going away mid-download is routine, not an error worth logging.
    if (err.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error(`[web] ${label} stream failed:`, err);
    }
    if (!res.destroyed) res.destroy();
  });
}

/** Opens a file for reading, resolving once the descriptor is open so a vanished file can still become a clean 404. */
function openReadStream(filePath) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.once("open", () => {
      stream.off("error", reject);
      resolve(stream);
    });
    stream.once("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function serveStatic(pathname, req, res) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: "Malformed URI" });
    return true;
  }

  const relative = decoded.replace(/^\/+/, "");
  const filePath = path.resolve(CLIENT_DIR, relative);
  if (filePath !== CLIENT_DIR && !filePath.startsWith(CLIENT_DIR + path.sep)) {
    return false;
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const immutable = decoded.startsWith("/assets/");
  const headers = {
    "content-type": MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "content-length": stat.size,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=0, must-revalidate",
  };

  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return true;
  }

  let stream;
  try {
    stream = await openReadStream(filePath);
  } catch (err) {
    // Removed between stat() and open(): fall through to the SSR handler / 404.
    if (err && (err.code === "ENOENT" || err.code === "EISDIR")) return false;
    throw err;
  }

  if (headers["content-type"].startsWith("text/html")) {
    // No static HTML is emitted today; if one ever is, it still gets the always-enforced CSP.
    res.setHeader("content-security-policy", CSP_ALWAYS_ENFORCED);
  }
  res.writeHead(200, headers);
  streamToResponse(stream, res, `static ${decoded}`);
  return true;
}

async function forwardToSsr(req, res, url) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else {
      headers.set(key, value);
    }
  }

  const method = req.method ?? "GET";
  const init = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }

  const request = new Request(url.toString(), init);
  const handler = await getSsrHandler();
  const webRes = await handler.fetch(request);

  const isHtml = (webRes.headers.get("content-type") ?? "").toLowerCase().includes("text/html");

  webRes.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name === "set-cookie") return;
    // HTML is re-framed below (buffered, own content-length).
    if (isHtml && (name === "content-length" || name === "transfer-encoding")) return;
    // The app must not be able to weaken the headers this server owns.
    if (name in BASE_SECURITY_HEADERS || name === "strict-transport-security") return;
    if (name === "content-security-policy" || name === "content-security-policy-report-only") return;
    res.setHeader(key, value);
  });
  const setCookies = typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  if (isHtml) {
    // The document is a small client-rendered shell (data loads in the
    // browser), so it is buffered: the CSP needs the hash of every inline
    // script, and headers cannot be sent after the body has started.
    const html = webRes.body ? await webRes.text() : "";
    const payload = Buffer.from(html, "utf8");
    applyHtmlSecurityHeaders(res, html);
    res.setHeader("content-length", payload.byteLength);
    res.writeHead(webRes.status);
    res.end(method === "HEAD" ? undefined : payload);
    return;
  }

  res.writeHead(webRes.status);
  if (!webRes.body) {
    res.end();
    return;
  }
  streamToResponse(Readable.fromWeb(webRes.body), res, `ssr ${url.pathname}`);
}

const server = http.createServer((req, res) => {
  void (async () => {
    applySecurityHeaders(req, res);
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (await serveStatic(url.pathname, req, res)) return;
    }

    await forwardToSsr(req, res, url);
  })().catch((err) => {
    console.error("[web] request failed:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal Server Error" });
    } else {
      res.destroy();
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[web] listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// Last line of defence. Request handling and every stream above have their
// own error handling; anything that still escapes is logged with its stack
// instead of silently killing the server. This process holds no state that an
// escaped error could corrupt (each request is independent), so it keeps
// serving rather than dropping every in-flight request.
process.on("uncaughtException", (err, origin) => {
  console.error(`[web] uncaught exception (${origin}):`, err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[web] unhandled promise rejection:", reason);
});

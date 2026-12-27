import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { TaskPreviewRow } from "../db/schema.js";
import { errorMessage } from "../errors.js";
import type { RunTokenSecret } from "../execution/run-tokens.js";
import {
  buildPreviewOrigin,
  derivePreviewSigningKey,
  parsePreviewSlugFromHost,
  PREVIEW_AUTH_CALLBACK_PATH,
  PREVIEW_COOKIE_NAME,
  signPreviewCookie,
  verifyPreviewCookie,
  verifyPreviewTicket,
  type PreviewHostConfig,
} from "./tokens.js";

export type ResolvedPreviewTarget =
  | { kind: "task"; orgId: string; hostSlug: string; preview: TaskPreviewRow }
  | {
      kind: "project_main";
      orgId: string;
      hostSlug: string;
      project: { id: string; orgId: string; slug: string; previewSlug: string; name: string };
      preview: TaskPreviewRow | null;
    };

export interface PreviewProxyOptions {
  resolvePreviewHost(hostSlug: string): Promise<ResolvedPreviewTarget | null>;
  runTokenSecret: RunTokenSecret;
  controlPlaneUrl: string;
  hostConfig: PreviewHostConfig;
  /** Maximum time to establish the TCP connection to the preview upstream. */
  upstreamConnectTimeoutMs?: number;
  /**
   * Maximum time an HTTP exchange may go without any bytes flowing on the upstream socket. Any data in
   * either direction resets it, so an SSE stream that keeps sending is never cut; a silent one is.
   */
  upstreamIdleTimeoutMs?: number;
}

const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 5 * 60_000;
/** A session this close to the preview's own expiry is not renewed; it only differs by rounding. */
const SESSION_RENEWAL_SLACK_MS = 5_000;
/** Upper bound on the upstream's HTTP 101 response head buffered while sanitizing an upgrade. */
const MAX_UPGRADE_RESPONSE_HEAD_BYTES = 64 * 1024;

class UpstreamTimeoutError extends Error {
  constructor(readonly phase: "connect" | "idle") {
    super(phase === "connect" ? "connection timed out" : "no data received before the idle timeout");
    this.name = "UpstreamTimeoutError";
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  title: string,
  message: string,
  options?: { backUrl?: string; backLabel?: string; refreshSec?: number; headers?: Record<string, string | string[]> },
): void {
  const refreshTag = options?.refreshSec
    ? `<meta http-equiv="refresh" content="${options.refreshSec}">`
    : "";
  const linkHtml = options?.backUrl
    ? `<p style="margin-top:16px"><a href="${escapeHtml(options.backUrl)}" style="color:#2563eb;text-decoration:none;font-weight:500">${escapeHtml(options.backLabel ?? "Back to SDLC-AI →")}</a></p>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  ${refreshTag}
  <title>${escapeHtml(title)} · SDLC-AI Preview</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 20px;">
  <main style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;box-shadow:0 1px 2px rgba(15,23,42,0.04);">
    <h1 style="margin:0 0 10px;font-size:20px;font-weight:600;">${escapeHtml(title)}</h1>
    <p style="margin:0;color:#475569;line-height:1.55;">${escapeHtml(message)}</p>
    ${linkHtml}
  </main>
</body>
</html>`;

  const headers: Record<string, string | string[]> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...(options?.headers ?? {}),
  };
  res.writeHead(statusCode, headers);
  res.end(html);
}

function parseCookies(cookieHeader: string | string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!raw) return map;
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

const STRIPPED_PREVIEW_COOKIE_NAMES = new Set([
  PREVIEW_COOKIE_NAME.toLowerCase(),
  "sdlc_session",
  "__host-sdlc_session",
]);

export function stripPreviewCookieHeader(cookieHeader: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!raw) return undefined;
  const kept: string[] = [];
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key && !STRIPPED_PREVIEW_COOKIE_NAMES.has(key.toLowerCase())) {
      kept.push(part.trim());
    }
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/**
 * Sanitizes `Set-Cookie` headers coming from a preview app before they reach the browser:
 * - drops cookies that use the proxy's own session cookie name (or the control plane's), and nameless
 *   cookies, which browsers serialize as a bare value that can impersonate `name=value`;
 * - removes every `Domain` attribute so cookies are host-only and can never be scoped to the shared
 *   parent domain, i.e. to sibling preview hosts or the control plane.
 */
export function sanitizeUpstreamSetCookie(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    const parts = raw.split(";");
    const pair = parts[0] ?? "";
    const eqIdx = pair.indexOf("=");
    const name = eqIdx > 0 ? pair.slice(0, eqIdx).trim() : "";
    if (!name || STRIPPED_PREVIEW_COOKIE_NAMES.has(name.toLowerCase())) continue;
    const attrs = parts.slice(1).filter((attr) => !/^\s*domain\s*(=|$)/i.test(attr));
    out.push([pair, ...attrs].join(";"));
  }
  return out;
}

function rewriteLocationHeader(
  locationValue: string,
  targetPort: number,
  publicOrigin: string,
): string {
  const localhostRe = new RegExp(`^https?://(?:localhost|127\\.0\\.0\\.1):${targetPort}(?=/|$|\\?|#)`, "i");
  return locationValue.replace(localhostRe, publicOrigin);
}

function sanitizeExposePath(raw: string | null | undefined): string {
  if (!raw) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\x00-\x1f\x7f]/.test(raw)) {
    return "/";
  }
  return raw;
}

function isRequestHttps(req: IncomingMessage, scheme: "http" | "https" | undefined): boolean {
  if (scheme === "https") return true;
  const xfProto = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  return proto?.toLowerCase().split(",")[0]?.trim() === "https";
}

function buildUpstreamHttpHeaders(
  req: IncomingMessage,
  preview: TaskPreviewRow,
  https: boolean,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "cookie") continue;
    out[key] = val;
  }

  out.host = preview.rewriteHost
    ? `localhost:${preview.targetPort}`
    : (req.headers.host ?? `localhost:${preview.targetPort}`);

  const cleanedCookie = stripPreviewCookieHeader(req.headers.cookie);
  if (cleanedCookie) {
    out.cookie = cleanedCookie;
  }

  if (req.headers.host && !out["x-forwarded-host"]) {
    out["x-forwarded-host"] = req.headers.host;
  }
  if (!out["x-forwarded-proto"]) {
    out["x-forwarded-proto"] = https ? "https" : "http";
  }

  const remoteAddr = req.socket.remoteAddress;
  if (remoteAddr) {
    const existingXff = out["x-forwarded-for"];
    out["x-forwarded-for"] = existingXff
      ? `${Array.isArray(existingXff) ? existingXff.join(", ") : existingXff}, ${remoteAddr}`
      : remoteAddr;
  }

  return out;
}

function headerToString(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v.join(", ") : v;
}

export class PreviewProxy {
  private readonly resolvePreviewHost: (hostSlug: string) => Promise<ResolvedPreviewTarget | null>;
  private readonly signingKey: Buffer;
  private readonly controlPlaneUrl: string;
  private readonly hostConfig: PreviewHostConfig;
  private readonly upstreamConnectTimeoutMs: number;
  private readonly upstreamIdleTimeoutMs: number;

  constructor(options: PreviewProxyOptions) {
    this.resolvePreviewHost = options.resolvePreviewHost;
    this.signingKey = derivePreviewSigningKey(options.runTokenSecret);
    this.controlPlaneUrl = options.controlPlaneUrl.replace(/\/+$/, "");
    this.hostConfig = options.hostConfig;
    this.upstreamConnectTimeoutMs = Math.max(1, options.upstreamConnectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS);
    this.upstreamIdleTimeoutMs = Math.max(1, options.upstreamIdleTimeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS);
  }

  extractSlug(hostHeader: string | undefined): string | null {
    return parsePreviewSlugFromHost(hostHeader, this.hostConfig);
  }

  /** Tells a host that maps to nothing (`target: null`) from a lookup that failed. */
  private async lookUpHost(slug: string): Promise<{ ok: true; target: ResolvedPreviewTarget | null } | { ok: false }> {
    try {
      return { ok: true, target: await this.resolvePreviewHost(slug) };
    } catch (err) {
      console.error(`[preview] host lookup failed for "${slug}": ${errorMessage(err)}`);
      return { ok: false };
    }
  }

  private taskUrl(taskId: string | null | undefined): string {
    return taskId ? `${this.controlPlaneUrl}/tasks/${encodeURIComponent(taskId)}` : this.controlPlaneUrl;
  }

  private backUrl(target: ResolvedPreviewTarget | null, preview: TaskPreviewRow | null): string {
    if (preview?.taskId) {
      return this.taskUrl(preview.taskId);
    }
    if (target?.kind === "project_main") {
      return `${this.controlPlaneUrl}/projects/${encodeURIComponent(target.project.slug)}`;
    }
    return this.controlPlaneUrl;
  }

  /** A `Set-Cookie` value for a session on `target` that lasts until the preview expires. */
  private sessionCookie(target: ResolvedPreviewTarget, preview: TaskPreviewRow, https: boolean): string {
    const remainingSec = Math.max(60, Math.floor((preview.expiresAt.getTime() - Date.now()) / 1000));
    const value = signPreviewCookie(this.signingKey, {
      orgId: target.orgId,
      previewId: preview.id,
      slug: target.hostSlug,
      taskId: preview.taskId,
      expSec: Math.floor(Date.now() / 1000) + remainingSec,
    });
    const parts = [`${PREVIEW_COOKIE_NAME}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${remainingSec}`];
    if (https) parts.push("Secure");
    return parts.join("; ");
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.pause();
    const slug = this.extractSlug(req.headers.host);
    if (!slug) {
      req.resume();
      sendHtml(res, 404, "Preview Not Found", "Unknown preview host.", { backUrl: this.controlPlaneUrl });
      return;
    }

    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || "/", "http://preview.local");
    } catch {
      req.resume();
      sendHtml(res, 400, "Bad Request", "Malformed request URL.", { backUrl: this.controlPlaneUrl });
      return;
    }

    const lookup = await this.lookUpHost(slug);
    if (!lookup.ok) {
      req.resume();
      sendHtml(res, 503, "Preview Temporarily Unavailable", "This preview could not be looked up. Please retry shortly.", {
        backUrl: this.controlPlaneUrl,
        refreshSec: 5,
      });
      return;
    }
    const { target } = lookup;
    const preview = target?.preview ?? null;
    const https = isRequestHttps(req, this.hostConfig.scheme);

    if (reqUrl.pathname === PREVIEW_AUTH_CALLBACK_PATH) {
      req.resume();
      const ticketRaw = reqUrl.searchParams.get("ticket") ?? "";
      const ticket = verifyPreviewTicket(this.signingKey, ticketRaw);
      if (
        !ticket ||
        !target ||
        !preview ||
        preview.id !== ticket.previewId ||
        target.hostSlug !== ticket.slug ||
        ticket.orgId !== target.orgId ||
        preview.orgId !== target.orgId
      ) {
        sendHtml(
          res,
          403,
          "Invalid or Expired Preview Link",
          "This preview launch link has expired or no longer matches a live preview. Re-open it from SDLC-AI.",
          { backUrl: this.controlPlaneUrl },
        );
        return;
      }
      if (preview.status === "STARTING") {
        sendHtml(
          res,
          503,
          "Preview Starting",
          "The preview container is still booting up. This page will refresh automatically.",
          { backUrl: this.backUrl(target, preview), refreshSec: 3 },
        );
        return;
      }
      if (preview.status !== "RUNNING") {
        sendHtml(
          res,
          404,
          "Preview Unavailable",
          preview.error || "This preview is no longer running.",
          { backUrl: this.backUrl(target, preview) },
        );
        return;
      }

      res.writeHead(302, {
        "Set-Cookie": this.sessionCookie(target, preview, https),
        Location: sanitizeExposePath(preview.exposePath),
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    if (!target) {
      req.resume();
      sendHtml(
        res,
        404,
        "Preview Not Running",
        "This ephemeral feature preview has stopped or expired. You can start a new preview from SDLC-AI.",
        { backUrl: this.controlPlaneUrl },
      );
      return;
    }

    if (target.kind === "project_main" && !preview) {
      req.resume();
      sendHtml(
        res,
        404,
        "Preview Not Active",
        "No preview is currently active for this URL. Start and promote a preview from SDLC-AI.",
        { backUrl: this.controlPlaneUrl },
      );
      return;
    }

    if (!preview || preview.status === "STOPPED" || preview.status === "FAILED" || preview.status === "STOPPING") {
      req.resume();
      const msg =
        preview?.status === "FAILED" && preview.error
          ? `Preview failed: ${preview.error}`
          : "This ephemeral feature preview has stopped or expired. You can start a new preview from SDLC-AI.";
      sendHtml(res, 404, "Preview Not Running", msg, { backUrl: this.backUrl(target, preview) });
      return;
    }

    if (preview.status === "STARTING") {
      req.resume();
      sendHtml(
        res,
        503,
        "Preview Starting…",
        "Your preview environment is starting up. This page will refresh automatically once ready.",
        { backUrl: this.backUrl(target, preview), refreshSec: 3 },
      );
      return;
    }

    if (preview.expiresAt.getTime() <= Date.now()) {
      req.resume();
      sendHtml(
        res,
        404,
        "Preview Expired",
        "This preview has reached its TTL limit. Restart it from SDLC-AI if needed.",
        { backUrl: this.backUrl(target, preview) },
      );
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get(PREVIEW_COOKIE_NAME) ?? "";
    const session = verifyPreviewCookie(this.signingKey, cookieToken);
    if (
      !session ||
      session.previewId !== preview.id ||
      session.slug !== target.hostSlug ||
      session.orgId !== target.orgId ||
      preview.orgId !== target.orgId
    ) {
      req.resume();
      if (
        target.kind === "project_main" &&
        session &&
        session.slug === target.hostSlug &&
        session.orgId === target.orgId &&
        session.previewId !== preview.id
      ) {
        sendHtml(
          res,
          401,
          "Main Preview Updated",
          "This Main Preview URL now points to a different preview. Open the Main Preview from SDLC-AI to switch sessions.",
          {
            backUrl: this.backUrl(target, preview),
            backLabel: preview.taskId ? "Open Current Main Task →" : "Open Project in SDLC-AI →",
          },
        );
        return;
      }
      sendHtml(
        res,
        401,
        "Preview Session Required",
        "Please open this feature preview using the Open Preview button in SDLC-AI.",
        {
          backUrl: this.backUrl(target, preview),
          backLabel: preview.taskId
            ? "Open Task in SDLC-AI →"
            : target.kind === "project_main"
              ? "Open Project in SDLC-AI →"
              : "Open SDLC-AI →",
        },
      );
      return;
    }

    if (!preview.upstreamHost || !preview.upstreamPort) {
      req.resume();
      sendHtml(
        res,
        502,
        "Preview Upstream Unavailable",
        "The preview container has not published an upstream address yet.",
        { backUrl: this.backUrl(target, preview) },
      );
      return;
    }

    // The preview was extended after this session started: let the session last as long as the preview.
    const renewedCookie =
      preview.expiresAt.getTime() - session.exp * 1000 > SESSION_RENEWAL_SLACK_MS
        ? this.sessionCookie(target, preview, https)
        : null;

    const upstreamHost = preview.upstreamHost;
    const upstreamPort = preview.upstreamPort;
    const publicOrigin = buildPreviewOrigin(target.hostSlug, {
      ...this.hostConfig,
      scheme: https ? "https" : "http",
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      let connectTimer: NodeJS.Timeout | null = null;
      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      const done = () => {
        clearConnectTimer();
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const upstreamReq = http.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: req.url || "/",
          headers: buildUpstreamHttpHeaders(req, preview, https),
        },
        (upstreamRes) => {
          const responseHeaders: http.OutgoingHttpHeaders = {};
          for (const [key, val] of Object.entries(upstreamRes.headers)) {
            if (val === undefined) continue;
            const lowerKey = key.toLowerCase();
            if (lowerKey === "set-cookie") {
              const cookies = sanitizeUpstreamSetCookie(Array.isArray(val) ? val : [val]);
              if (cookies.length > 0) responseHeaders[key] = cookies;
            } else if (lowerKey === "location") {
              if (Array.isArray(val)) {
                responseHeaders[key] = val.map((v) => rewriteLocationHeader(v, preview.targetPort, publicOrigin));
              } else {
                responseHeaders[key] = rewriteLocationHeader(val, preview.targetPort, publicOrigin);
              }
            } else {
              responseHeaders[key] = val;
            }
          }
          if (renewedCookie) {
            const appCookies = responseHeaders["set-cookie"];
            responseHeaders["set-cookie"] = [...(Array.isArray(appCookies) ? appCookies : []), renewedCookie];
            // No cache may keep a response that carries a session.
            responseHeaders["cache-control"] = "no-store";
          }
          responseHeaders["x-sdlc-preview-id"] = preview.id;
          if (preview.taskId) {
            responseHeaders["x-sdlc-preview-task"] = preview.taskId;
          }
          responseHeaders["x-sdlc-preview-mode"] = target.kind;

          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", done);
          upstreamRes.on("error", () => {
            if (!res.writableEnded) res.destroy();
            done();
          });
          // Upstream went away mid-body without a clean end: do not leave the client hanging.
          upstreamRes.on("close", () => {
            if (!upstreamRes.complete && !res.writableEnded) res.destroy();
            done();
          });
        },
      );

      // Connect timeout: the socket idle timeout below only starts once the connection is up.
      connectTimer = setTimeout(() => {
        connectTimer = null;
        upstreamReq.destroy(new UpstreamTimeoutError("connect"));
      }, this.upstreamConnectTimeoutMs);
      connectTimer.unref?.();
      upstreamReq.on("socket", (upstreamSocket) => {
        if (!upstreamSocket.connecting) {
          clearConnectTimer();
          return;
        }
        upstreamSocket.once("connect", clearConnectTimer);
      });
      // Idle timeout: a socket timeout fires only after this long with no bytes read or written, so a
      // long-lived SSE stream or long-poll that keeps producing data is left alone.
      upstreamReq.setTimeout(this.upstreamIdleTimeoutMs, () => {
        upstreamReq.destroy(new UpstreamTimeoutError("idle"));
      });

      upstreamReq.on("error", (err) => {
        clearConnectTimer();
        if (!res.headersSent && !res.destroyed) {
          const timedOut = err instanceof UpstreamTimeoutError;
          sendHtml(
            res,
            timedOut ? 504 : 502,
            timedOut ? "Preview Timed Out" : "Preview Connection Failed",
            timedOut
              ? `The preview server did not respond in time (${err.message}). Wait a moment or check the preview logs in SDLC-AI.`
              : `Could not connect to the preview server (${err.message}). Wait a moment or check the preview logs in SDLC-AI.`,
            { backUrl: this.backUrl(target, preview) },
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });

      const abortUpstream = () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
        done();
      };
      req.on("aborted", abortUpstream);
      // "close" on the response also fires when the client disconnects after its request was fully
      // received (mid-SSE / long-poll), which "aborted" on the request does not reliably cover.
      res.on("close", () => {
        if (!res.writableFinished) abortUpstream();
      });

      if (req.readableEnded) {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
        req.resume();
      }
    });
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
    const slug = this.extractSlug(req.headers.host);
    if (!slug) {
      return false;
    }

    const rejectSocket = (statusLine: string) => {
      if (!socket.destroyed) {
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      }
    };

    const lookup = await this.lookUpHost(slug);
    if (!lookup.ok) {
      rejectSocket("503 Service Unavailable");
      return true;
    }
    const { target } = lookup;
    const preview = target?.preview ?? null;
    if (!target || !preview || preview.status !== "RUNNING" || preview.expiresAt.getTime() <= Date.now()) {
      rejectSocket("404 Not Found");
      return true;
    }

    const cookies = parseCookies(req.headers.cookie);
    const session = verifyPreviewCookie(this.signingKey, cookies.get(PREVIEW_COOKIE_NAME) ?? "");
    if (
      !session ||
      session.previewId !== preview.id ||
      session.slug !== target.hostSlug ||
      session.orgId !== target.orgId ||
      preview.orgId !== target.orgId
    ) {
      rejectSocket("401 Unauthorized");
      return true;
    }

    if (!preview.upstreamHost || !preview.upstreamPort) {
      rejectSocket("502 Bad Gateway");
      return true;
    }

    const https = isRequestHttps(req, this.hostConfig.scheme);
    const upstream = net.connect({ host: preview.upstreamHost, port: preview.upstreamPort });
    const connectTimer = setTimeout(() => {
      upstream.destroy(new Error("Preview upstream connection timed out"));
    }, this.upstreamConnectTimeoutMs);
    connectTimer.unref?.();
    upstream.once("close", () => clearTimeout(connectTimer));

    upstream.once("connect", () => {
      clearTimeout(connectTimer);
      const headerLines: string[] = [];
      let sawHost = false;
      let sawXffHost = false;
      let sawXffProto = false;

      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (!name || value === undefined) continue;
        const lower = name.toLowerCase();

        if (lower === "host") {
          sawHost = true;
          const rewritten = preview.rewriteHost ? `localhost:${preview.targetPort}` : value;
          headerLines.push(`${name}: ${rewritten}`);
          continue;
        }
        if (lower === "cookie") {
          const cleaned = stripPreviewCookieHeader(value);
          if (cleaned) {
            headerLines.push(`${name}: ${cleaned}`);
          }
          continue;
        }
        if (lower === "x-forwarded-host") sawXffHost = true;
        if (lower === "x-forwarded-proto") sawXffProto = true;
        headerLines.push(`${name}: ${value}`);
      }

      if (!sawHost) {
        headerLines.push(`Host: localhost:${preview.targetPort}`);
      }
      const origHost = headerToString(req.headers, "host");
      if (!sawXffHost && origHost) {
        headerLines.push(`X-Forwarded-Host: ${origHost}`);
      }
      if (!sawXffProto) {
        headerLines.push(`X-Forwarded-Proto: ${https ? "https" : "http"}`);
      }

      const rawReq =
        `${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion || "1.1"}\r\n` +
        `${headerLines.join("\r\n")}\r\n\r\n`;

      upstream.write(rawReq);
      if (head.length > 0) {
        upstream.write(head);
      }

      // The upstream's handshake response head is rewritten before the tunnel becomes a raw pipe, so a
      // preview app cannot use the 101 response to slip past the Set-Cookie sanitization.
      const headChunks: Buffer[] = [];
      let headBytes = 0;
      const onHeadData = (chunk: Buffer) => {
        headChunks.push(chunk);
        headBytes += chunk.length;
        const buffered = Buffer.concat(headChunks, headBytes);
        const headEnd = buffered.indexOf("\r\n\r\n");
        if (headEnd === -1) {
          if (headBytes > MAX_UPGRADE_RESPONSE_HEAD_BYTES) {
            upstream.off("data", onHeadData);
            upstream.destroy();
            if (!socket.destroyed) socket.destroy();
          }
          return;
        }
        upstream.off("data", onHeadData);
        upstream.pause();
        const headText = buffered.subarray(0, headEnd).toString("latin1");
        const rest = buffered.subarray(headEnd + 4);
        const lines: string[] = [];
        for (const line of headText.split("\r\n")) {
          const match = /^set-cookie\s*:(.*)$/i.exec(line);
          if (!match) {
            lines.push(line);
            continue;
          }
          const [kept] = sanitizeUpstreamSetCookie([(match[1] ?? "").trim()]);
          if (kept !== undefined) lines.push(`Set-Cookie: ${kept}`);
        }
        if (!socket.destroyed) {
          socket.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
          if (rest.length > 0) socket.write(rest);
          upstream.pipe(socket);
        }
        upstream.resume();
      };
      upstream.on("data", onHeadData);
      socket.pipe(upstream);
    });

    const cleanup = () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!socket.destroyed) socket.destroy();
    };
    upstream.on("error", () => {
      rejectSocket("502 Bad Gateway");
      cleanup();
    });
    socket.on("error", cleanup);
    socket.on("end", cleanup);
    upstream.on("end", cleanup);
    upstream.on("close", cleanup);
    socket.on("close", cleanup);

    return true;
  }
}

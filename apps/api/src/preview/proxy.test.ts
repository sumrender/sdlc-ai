import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, it } from "node:test";
import type { TaskPreviewRow } from "../db/schema.js";
import { PreviewProxy, stripPreviewCookieHeader } from "./proxy.js";
import { derivePreviewSigningKey, PREVIEW_COOKIE_NAME, signPreviewTicket } from "./tokens.js";

const SECRET = "test-preview-proxy-secret";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function listenServer(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

function makePreviewRow(overrides: Partial<TaskPreviewRow> = {}): TaskPreviewRow {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    taskId: "22222222-2222-2222-2222-222222222222",
    projectId: "33333333-3333-3333-3333-333333333333",
    slug: "abcd1234",
    status: "RUNNING",
    branchName: "task/1-demo",
    commitSha: "a".repeat(40),
    executionRef: "fake-prev",
    upstreamHost: "127.0.0.1",
    upstreamPort: 5173,
    targetPort: 5173,
    exposePath: "/app",
    rewriteHost: true,
    ttlMinutes: 30,
    expiresAt: new Date(Date.now() + 30 * 60_000),
    startedAt: new Date(),
    readyAt: new Date(),
    stoppedAt: null,
    error: null,
    createdAt: new Date(),
    ...overrides,
  };
}

describe("PreviewProxy HTTP and WebSocket forwarding", () => {
  it("strips only the internal preview cookie from Cookie headers", () => {
    assert.equal(
      stripPreviewCookieHeader(`session=app1; ${PREVIEW_COOKIE_NAME}=secret.sig; theme=dark`),
      "session=app1; theme=dark",
    );
    assert.equal(stripPreviewCookieHeader(`${PREVIEW_COOKIE_NAME}=onlyme`), undefined);
  });

  it("handles STARTING, STOPPED, unauthenticated 401, ticket auth exchange, Host/Location rewrites, and WebSocket upgrades", async () => {
    let seenHost = "";
    let seenCookie = "";
    let wsSeenHost = "";
    let wsSeenCookie = "";

    const upstream = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      seenCookie = req.headers.cookie ?? "";
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://localhost:5173/dashboard" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, host: seenHost, cookie: seenCookie }));
    });
    upstream.on("upgrade", (req, socket, head) => {
      wsSeenHost = req.headers.host ?? "";
      wsSeenCookie = req.headers.cookie ?? "";
      cleanups.push(async () => {
        if (!socket.destroyed) socket.destroy();
      });
      socket.on("end", () => {
        if (!socket.destroyed) socket.destroy();
      });
      const key = req.headers["sec-websocket-key"] ?? "";
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (head.length > 0) socket.write(head);
      socket.on("data", (buf) => {
        socket.write(buf);
      });
    });
    const upstreamPort = await listenServer(upstream);

    let currentRow: TaskPreviewRow | null = makePreviewRow({
      status: "STARTING",
      upstreamHost: null,
      upstreamPort: null,
    });

    const proxy = new PreviewProxy({
      resolvePreviewBySlug: async (slug) => (currentRow && currentRow.slug === slug ? currentRow : null),
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.sumrender.in",
      hostConfig: { baseDomain: "sumrender.in", hostPrefix: "preview-", scheme: "https" },
    });

    const proxyServer = http.createServer((req, res) => {
      void proxy.handleHttp(req, res);
    });
    proxyServer.on("upgrade", (req, socket, head) => {
      void proxy.handleUpgrade(req, socket, head);
    });
    const proxyPort = await listenServer(proxyServer);

    const reqProxy = (path: string, extraHeaders: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const r = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path,
            method: "GET",
            headers: {
              Host: "preview-abcd1234.sumrender.in",
              Connection: "close",
              ...extraHeaders,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        r.on("error", reject);
        r.end();
      });

    // 1. STARTING -> 503
    const startingRes = await reqProxy("/app");
    assert.equal(startingRes.status, 503);

    // 2. RUNNING without cookie -> 401
    currentRow = makePreviewRow({
      status: "RUNNING",
      upstreamHost: "127.0.0.1",
      upstreamPort,
    });
    const unauthRes = await reqProxy("/app");
    assert.equal(unauthRes.status, 401);

    // 3. Exchange valid ticket -> 302 with HttpOnly Secure cookie
    const signingKey = derivePreviewSigningKey(SECRET);
    const ticket = signPreviewTicket(signingKey, {
      previewId: currentRow.id,
      slug: currentRow.slug,
      taskId: currentRow.taskId,
    });
    const authRes = await reqProxy(`/__sdlc_preview_auth?ticket=${encodeURIComponent(ticket)}`, {
      "X-Forwarded-Proto": "https",
    });
    assert.equal(authRes.status, 302);
    assert.equal(authRes.headers.location, "/app");
    const rawSetCookie = authRes.headers["set-cookie"];
    const setCookie = Array.isArray(rawSetCookie) ? rawSetCookie[0] ?? "" : rawSetCookie ?? "";
    assert.match(setCookie, /__sdlc_preview=.*HttpOnly.*SameSite=Lax.*Secure/);
    const cookiePair = setCookie.split(";")[0]!;

    // 4. Proxied HTTP request strips __sdlc_preview cookie & rewrites Host
    const okRes = await reqProxy("/api/hello", {
      Cookie: `app_session=xyz; ${cookiePair}`,
    });
    assert.equal(okRes.status, 200);
    const payload = JSON.parse(okRes.body) as { path: string; host: string; cookie: string };
    assert.equal(payload.path, "/api/hello");
    assert.equal(payload.host, "localhost:5173");
    assert.equal(payload.cookie, "app_session=xyz");

    // 5. Location header pointing to http://localhost:5173 is rewritten to public origin
    const redirectRes = await reqProxy("/redirect", {
      Cookie: cookiePair,
      "X-Forwarded-Proto": "https",
    });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.location, "https://preview-abcd1234.sumrender.in/dashboard");

    // 6. Unauthenticated WebSocket upgrade gets 401
    const unauthWs = await new Promise<string>((resolve) => {
      const sock = net.connect(proxyPort, "127.0.0.1", () => {
        sock.write(
          "GET /ws HTTP/1.1\r\n" +
            "Host: preview-abcd1234.sumrender.in\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      sock.once("data", (chunk) => {
        resolve(chunk.toString("utf8"));
        sock.destroy();
      });
    });
    assert.match(unauthWs, /^HTTP\/1\.1 401/);

    // 7. Authenticated WebSocket upgrade pipes bidirectionally, rewrites Host & strips cookie
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(proxyPort, "127.0.0.1", () => {
        sock.write(
          "GET /ws HTTP/1.1\r\n" +
            "Host: preview-abcd1234.sumrender.in\r\n" +
            `Cookie: app_ws=1; ${cookiePair}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let handshakeDone = false;
      sock.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (!handshakeDone && text.includes("101 Switching Protocols")) {
          handshakeDone = true;
          sock.write("PING_FRAME_PAYLOAD");
          return;
        }
        if (handshakeDone && text.includes("PING_FRAME_PAYLOAD")) {
          resolve(text);
          sock.destroy();
        }
      });
      sock.on("error", reject);
    });
    assert.equal(wsEcho, "PING_FRAME_PAYLOAD");
    assert.equal(wsSeenHost, "localhost:5173");
    assert.equal(wsSeenCookie, "app_ws=1");

    // 8. STOPPED -> 404
    currentRow = makePreviewRow({ status: "STOPPED" });
    const stoppedRes = await reqProxy("/app", { Cookie: cookiePair });
    assert.equal(stoppedRes.status, 404);
  });
});

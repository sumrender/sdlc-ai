import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, it, mock } from "node:test";
import type { TaskPreviewRow } from "../db/schema.js";
import {
  PreviewProxy,
  sanitizeUpstreamSetCookie,
  stripPreviewCookieHeader,
  type PreviewProxyOptions,
  type ResolvedPreviewTarget,
} from "./proxy.js";
import { derivePreviewSigningKey, PREVIEW_COOKIE_NAME, signPreviewCookie, signPreviewTicket, verifyPreviewCookie } from "./tokens.js";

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
    orgId: "44444444-4444-4444-4444-444444444444",
    taskId: "22222222-2222-2222-2222-222222222222",
    projectId: "33333333-3333-3333-3333-333333333333",
    slug: "abcd1234",
    status: "RUNNING",
    isMain: false,
    promotedAt: null,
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
  it("strips internal preview and control-plane auth cookies from Cookie headers", () => {
    assert.equal(
      stripPreviewCookieHeader(
        `session=app1; ${PREVIEW_COOKIE_NAME}=secret.sig; sdlc_session=cp1; __Host-sdlc_session=cp2; theme=dark`,
      ),
      "session=app1; theme=dark",
    );
    assert.equal(
      stripPreviewCookieHeader(`${PREVIEW_COOKIE_NAME}=onlyme; SDLC_SESSION=abc; __HOST-SDLC_SESSION=def`),
      undefined,
    );
  });

  it("answers 503, not 404 or 403, when the preview host lookup fails", async () => {
    const proxy = new PreviewProxy({
      resolvePreviewHost: async () => {
        throw new Error("database unavailable");
      },
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { hostPrefix: "preview-", baseDomain: "example.com", scheme: "https" },
    });
    const server = http.createServer((req, res) => void proxy.handleHttp(req, res));
    server.on("upgrade", (req, socket, head) => void proxy.handleUpgrade(req, socket, head));
    const port = await listenServer(server);
    const headers = { Host: "preview-abcd1234.example.com" };
    const logged = mock.method(console, "error", () => undefined);
    try {
      const statusFor = (path: string, extra: Record<string, string> = {}): Promise<number | undefined> =>
        new Promise((resolve, reject) => {
          http
            .get({ host: "127.0.0.1", port, path, headers: { ...headers, ...extra } }, (res) => {
              res.resume();
              resolve(res.statusCode);
            })
            .on("error", reject);
        });
      assert.equal(await statusFor("/"), 503);
      assert.equal(await statusFor("/__sdlc_preview_auth?ticket=x"), 503);
      assert.equal(await statusFor("/ws", { Connection: "Upgrade", Upgrade: "websocket" }), 503);
      assert.equal(logged.mock.callCount(), 3);
      assert.match(String(logged.mock.calls[0]?.arguments[0]), /database unavailable/);
    } finally {
      logged.mock.restore();
    }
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
      resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> =>
        currentRow && currentRow.slug === slug
          ? { kind: "task", orgId: currentRow.orgId, hostSlug: slug, preview: currentRow }
          : null,
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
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
              Host: "preview-abcd1234.example.com",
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

    // 3. Cross-org ticket is rejected; valid ticket exchanges -> 302 with HttpOnly Secure cookie
    const signingKey = derivePreviewSigningKey(SECRET);
    const wrongOrgTicket = signPreviewTicket(signingKey, {
      orgId: "99999999-9999-9999-9999-999999999999",
      previewId: currentRow.id,
      slug: currentRow.slug,
      taskId: currentRow.taskId,
    });
    const wrongOrgRes = await reqProxy(`/__sdlc_preview_auth?ticket=${encodeURIComponent(wrongOrgTicket)}`);
    assert.equal(wrongOrgRes.status, 403);

    const ticket = signPreviewTicket(signingKey, {
      orgId: currentRow.orgId,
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
    assert.equal(redirectRes.headers.location, "https://preview-abcd1234.example.com/dashboard");

    // 6. Unauthenticated WebSocket upgrade gets 401
    const unauthWs = await new Promise<string>((resolve) => {
      const sock = net.connect(proxyPort, "127.0.0.1", () => {
        sock.write(
          "GET /ws HTTP/1.1\r\n" +
            "Host: preview-abcd1234.example.com\r\n" +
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
            "Host: preview-abcd1234.example.com\r\n" +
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

  it("serves project Main Preview (unpinned 404, Location rewrite to main host, WS upgrade, and stale-cookie 401 on swap)", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "http://localhost:5173/oauth/callback" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
    });
    upstream.on("upgrade", (req, socket, head) => {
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

    const taskARow = makePreviewRow({
      id: "aaaa1111-1111-1111-1111-111111111111",
      taskId: "aaaa2222-2222-2222-2222-222222222222",
      slug: "taskaaaa",
      isMain: true,
      promotedAt: new Date(),
      status: "RUNNING",
      upstreamHost: "127.0.0.1",
      upstreamPort,
    });
    const taskBRow = makePreviewRow({
      id: "bbbb1111-1111-1111-1111-111111111111",
      taskId: "bbbb2222-2222-2222-2222-222222222222",
      slug: "taskbbbb",
      isMain: true,
      promotedAt: new Date(),
      status: "RUNNING",
      upstreamHost: "127.0.0.1",
      upstreamPort,
    });

    let pinnedRow: TaskPreviewRow | null = null;
    const proxy = new PreviewProxy({
      resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> => {
        if (slug === "acme") {
          const orgId = "44444444-4444-4444-4444-444444444444";
          return {
            kind: "project_main",
            orgId,
            hostSlug: "acme",
            project: {
              id: "33333333-3333-3333-3333-333333333333",
              orgId,
              slug: "acme",
              previewSlug: "acme",
              name: "Acme",
            },
            preview: pinnedRow,
          };
        }
        if (slug === taskARow.slug) {
          return { kind: "task", orgId: taskARow.orgId, hostSlug: taskARow.slug, preview: taskARow };
        }
        return null;
      },
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
    });

    const proxyServer = http.createServer((req, res) => {
      void proxy.handleHttp(req, res);
    });
    proxyServer.on("upgrade", (req, socket, head) => {
      void proxy.handleUpgrade(req, socket, head);
    });
    const proxyPort = await listenServer(proxyServer);

    const reqHost = (host: string, path: string, extraHeaders: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const r = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path,
            method: "GET",
            headers: {
              Host: host,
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

    // 1. Unpinned project_main -> 404 "Preview Not Active" without leaking project slug
    const unpinnedRes = await reqHost("preview-acme.example.com", "/");
    assert.equal(unpinnedRes.status, 404);
    assert.match(unpinnedRes.body, /Preview Not Active/);
    assert.doesNotMatch(unpinnedRes.body, /projects\/acme/);

    // 2. Pin Task A -> ticket exchange for slug "acme", forward HTTP + headers + Location rewrite to preview-acme.example.com
    pinnedRow = taskARow;
    const signingKey = derivePreviewSigningKey(SECRET);
    const ticketA = signPreviewTicket(signingKey, {
      orgId: taskARow.orgId,
      previewId: taskARow.id,
      slug: "acme",
      taskId: taskARow.taskId,
    });
    const authARes = await reqHost("preview-acme.example.com", `/__sdlc_preview_auth?ticket=${encodeURIComponent(ticketA)}`, {
      "X-Forwarded-Proto": "https",
    });
    assert.equal(authARes.status, 302);
    const rawSetCookieA = authARes.headers["set-cookie"];
    const cookiePairA = (Array.isArray(rawSetCookieA) ? rawSetCookieA[0] ?? "" : rawSetCookieA ?? "").split(";")[0]!;

    const okRes = await reqHost("preview-acme.example.com", "/hello", { Cookie: cookiePairA });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers["x-sdlc-preview-task"], taskARow.taskId);
    assert.equal(okRes.headers["x-sdlc-preview-mode"], "project_main");

    const redirectRes = await reqHost("preview-acme.example.com", "/redirect", {
      Cookie: cookiePairA,
      "X-Forwarded-Proto": "https",
    });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.location, "https://preview-acme.example.com/oauth/callback");

    // 3. WebSocket upgrade works on project_main host
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(proxyPort, "127.0.0.1", () => {
        sock.write(
          "GET /ws HTTP/1.1\r\n" +
            "Host: preview-acme.example.com\r\n" +
            `Cookie: ${cookiePairA}\r\n` +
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
          sock.write("MAIN_WS_OK");
          return;
        }
        if (handshakeDone && text.includes("MAIN_WS_OK")) {
          resolve(text);
          sock.destroy();
        }
      });
      sock.on("error", reject);
    });
    assert.equal(wsEcho, "MAIN_WS_OK");

    // 4. Swap Main Preview to Task B -> Task A cookie on preview-acme gets 401 "Main Preview Updated"
    pinnedRow = taskBRow;
    const staleRes = await reqHost("preview-acme.example.com", "/hello", { Cookie: cookiePairA });
    assert.equal(staleRes.status, 401);
    assert.match(staleRes.body, /Main Preview Updated/);
    assert.match(staleRes.body, new RegExp(taskBRow.taskId));

    // Task A's dynamic URL still works with its own ticket
    const ticketDynA = signPreviewTicket(signingKey, {
      orgId: taskARow.orgId,
      previewId: taskARow.id,
      slug: taskARow.slug,
      taskId: taskARow.taskId,
    });
    const dynAuthRes = await reqHost(
      `preview-${taskARow.slug}.example.com`,
      `/__sdlc_preview_auth?ticket=${encodeURIComponent(ticketDynA)}`,
    );
    assert.equal(dynAuthRes.status, 302);
  });

  it("forwards buffered PATCH/POST JSON bodies and empty bodies across async resolvePreviewHost", async () => {
    const received: Array<{ method: string; url: string; contentLength: string | undefined; body: string }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({
          method: req.method ?? "",
          url: req.url ?? "",
          contentLength: req.headers["content-length"],
          body,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, receivedBytes: body.length }));
      });
    });
    const upstreamPort = await listenServer(upstream);

    const row = makePreviewRow({
      slug: "body1234",
      status: "RUNNING",
      upstreamHost: "127.0.0.1",
      upstreamPort,
    });

    const proxy = new PreviewProxy({
      resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> => {
        // Wait long enough for the client request body to buffer and req.complete to turn true while paused.
        await new Promise((r) => setTimeout(r, 25));
        return slug === row.slug ? { kind: "task", orgId: row.orgId, hostSlug: slug, preview: row } : null;
      },
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
    });

    const proxyServer = http.createServer((req, res) => {
      void proxy.handleHttp(req, res);
    });
    const proxyPort = await listenServer(proxyServer);

    const reqWithBody = (
      method: string,
      path: string,
      bodyText: string | null,
      extraHeaders: Record<string, string> = {},
    ) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const buf = bodyText !== null ? Buffer.from(bodyText, "utf8") : Buffer.alloc(0);
        const r = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path,
            method,
            headers: {
              Host: `preview-${row.slug}.example.com`,
              Connection: "close",
              "Content-Length": String(buf.length),
              ...(bodyText !== null ? { "Content-Type": "application/json" } : {}),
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
        r.end(buf);
      });

    const signingKey = derivePreviewSigningKey(SECRET);
    const ticket = signPreviewTicket(signingKey, {
      orgId: row.orgId,
      previewId: row.id,
      slug: row.slug,
      taskId: row.taskId,
    });
    const authRes = await reqWithBody("GET", `/__sdlc_preview_auth?ticket=${encodeURIComponent(ticket)}`, null);
    assert.equal(authRes.status, 302);
    const rawSetCookie = authRes.headers["set-cookie"];
    const cookiePair = (Array.isArray(rawSetCookie) ? rawSetCookie[0] ?? "" : rawSetCookie ?? "").split(";")[0]!;

    const jsonPayload = JSON.stringify({ userId: "u1", height: 183, goal: "muscle gain" });
    const patchRes = await reqWithBody("PATCH", "/api/profile/me", jsonPayload, { Cookie: cookiePair });
    assert.equal(patchRes.status, 200);
    assert.equal(JSON.parse(patchRes.body).receivedBytes, Buffer.byteLength(jsonPayload));

    const syncRes = await reqWithBody("POST", "/api/users/sync", null, { Cookie: cookiePair });
    assert.equal(syncRes.status, 200);
    assert.equal(JSON.parse(syncRes.body).receivedBytes, 0);

    assert.equal(received[0]?.method, "PATCH");
    assert.equal(received[0]?.url, "/api/profile/me");
    assert.equal(received[0]?.body, jsonPayload);
    assert.equal(received[1]?.method, "POST");
    assert.equal(received[1]?.url, "/api/users/sync");
    assert.equal(received[1]?.body, "");
  });

  it("M5: sanitizes unsafe protocol-relative or backslash exposePath values on auth callback redirect", async () => {
    for (const unsafePath of ["//evil.com", "/\\evil.com", "/app\r\nX-Injected: 1"]) {
      const row = makePreviewRow({
        slug: "safe1234",
        status: "RUNNING",
        exposePath: unsafePath,
        upstreamHost: "127.0.0.1",
        upstreamPort: 5173,
      });

      const proxy = new PreviewProxy({
        resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> =>
          slug === row.slug ? { kind: "task", orgId: row.orgId, hostSlug: slug, preview: row } : null,
        runTokenSecret: SECRET,
        controlPlaneUrl: "https://sdlc.example.com",
        hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
      });

      const proxyServer = http.createServer((req, res) => {
        void proxy.handleHttp(req, res);
      });
      const proxyPort = await listenServer(proxyServer);

      const signingKey = derivePreviewSigningKey(SECRET);
      const ticket = signPreviewTicket(signingKey, {
        orgId: row.orgId,
        previewId: row.id,
        slug: row.slug,
        taskId: row.taskId,
      });

      const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const r = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path: `/__sdlc_preview_auth?ticket=${encodeURIComponent(ticket)}`,
            method: "GET",
            headers: {
              Host: `preview-${row.slug}.example.com`,
              Connection: "close",
            },
          },
          (response) => {
            response.resume();
            response.on("end", () => {
              resolve({ status: response.statusCode ?? 0, headers: response.headers });
            });
          },
        );
        r.on("error", reject);
        r.end();
      });

      assert.equal(res.status, 302);
      assert.equal(res.headers.location, "/");
    }
  });

  it("proxies standalone project previews (taskId: null) without crashing on headers and routes project_main", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const upstreamPort = await listenServer(upstream);

    const row = makePreviewRow({
      taskId: null,
      slug: "stnd1234",
      branchName: "main",
      isMain: true,
      status: "RUNNING",
      exposePath: "/",
      upstreamHost: "127.0.0.1",
      upstreamPort,
      targetPort: upstreamPort,
    });

    const proxy = new PreviewProxy({
      resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> => {
        if (slug === "my-app") {
          return {
            kind: "project_main",
            orgId: row.orgId,
            hostSlug: "my-app",
            project: { id: row.projectId, orgId: row.orgId, slug: "my-app", previewSlug: "my-app", name: "My App" },
            preview: row,
          };
        }
        if (slug === row.slug) {
          return { kind: "task", orgId: row.orgId, hostSlug: row.slug, preview: row };
        }
        return null;
      },
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
    });

    const proxyServer = http.createServer((req, res) => {
      void proxy.handleHttp(req, res);
    });
    const proxyPort = await listenServer(proxyServer);

    const httpReq = (host: string, reqPath: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const r = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path: reqPath,
            method: "GET",
            headers: { Host: host, Connection: "close", ...headers },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          },
        );
        r.on("error", reject);
        r.end();
      });

    // Unauthenticated 401 should point back to the project URL (not /tasks/null)
    const unauth = await httpReq("preview-my-app.example.com", "/");
    assert.equal(unauth.status, 401);
    assert.ok(unauth.body.includes("https://sdlc.example.com/projects/my-app"));
    assert.equal(unauth.body.includes("/tasks/null"), false);

    // Exchange ticket with taskId: null
    const signingKey = derivePreviewSigningKey(SECRET);
    const ticket = signPreviewTicket(signingKey, {
      orgId: row.orgId,
      previewId: row.id,
      slug: "my-app",
      taskId: null,
    });
    const authRes = await httpReq(
      "preview-my-app.example.com",
      `/__sdlc_preview_auth?ticket=${encodeURIComponent(ticket)}`,
    );
    assert.equal(authRes.status, 302);
    const rawSetCookie = authRes.headers["set-cookie"];
    const cookiePair = (Array.isArray(rawSetCookie) ? rawSetCookie[0] ?? "" : rawSetCookie ?? "").split(";")[0]!;

    // Forwarded request includes x-sdlc-preview-id and omits x-sdlc-preview-task
    const proxied = await httpReq("preview-my-app.example.com", "/hello", { Cookie: cookiePair });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers["x-sdlc-preview-id"], row.id);
    assert.equal(proxied.headers["x-sdlc-preview-task"], undefined);
    assert.equal(proxied.headers["x-sdlc-preview-mode"], "project_main");
    assert.deepEqual(JSON.parse(proxied.body), { ok: true, path: "/hello" });
  });

  async function startAuthedProxy(
    upstreamPort: number,
    options: Partial<PreviewProxyOptions> = {},
    rowOverrides: Partial<TaskPreviewRow> = {},
  ) {
    const row = makePreviewRow({ slug: "hard1234", status: "RUNNING", upstreamHost: "127.0.0.1", upstreamPort, ...rowOverrides });
    const proxy = new PreviewProxy({
      resolvePreviewHost: async (slug): Promise<ResolvedPreviewTarget | null> =>
        slug === row.slug ? { kind: "task", orgId: row.orgId, hostSlug: slug, preview: row } : null,
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { baseDomain: "example.com", hostPrefix: "preview-", scheme: "https" },
      ...options,
    });
    const proxyServer = http.createServer((req, res) => {
      void proxy.handleHttp(req, res);
    });
    proxyServer.on("upgrade", (req, socket, head) => {
      void proxy.handleUpgrade(req, socket, head);
    });
    const proxyPort = await listenServer(proxyServer);
    const cookie = signPreviewCookie(derivePreviewSigningKey(SECRET), {
      orgId: row.orgId,
      previewId: row.id,
      slug: row.slug,
      taskId: row.taskId,
      expSec: Math.floor(row.expiresAt.getTime() / 1000),
    });
    const headers = {
      Host: `preview-${row.slug}.example.com`,
      Cookie: `${PREVIEW_COOKIE_NAME}=${cookie}`,
      Connection: "close",
    };
    return { row, proxyPort, headers };
  }

  async function waitUntil(check: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("sanitizeUpstreamSetCookie drops the proxy's own cookie names and every Domain attribute", () => {
    assert.deepEqual(
      sanitizeUpstreamSetCookie([
        "app=1; Path=/; Domain=.example.com; HttpOnly",
        "theme=dark; domain = example.com",
        "keep=me; Secure; SameSite=Lax",
        `${PREVIEW_COOKIE_NAME}=forged; Path=/`,
        ` ${PREVIEW_COOKIE_NAME.toUpperCase()} =forged`,
        "sdlc_session=x; Domain=example.com",
        "__Host-sdlc_session=x; Path=/; Secure",
        `=${PREVIEW_COOKIE_NAME}=nameless`,
        "novalue",
        "domainish=ok; Path=/",
      ]),
      ["app=1; Path=/; HttpOnly", "theme=dark", "keep=me; Secure; SameSite=Lax", "domainish=ok; Path=/"],
    );
  });

  it("sanitizes upstream Set-Cookie on HTTP responses and on the WebSocket upgrade response", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Set-Cookie": [
          "app=1; Path=/; Domain=.example.com",
          `${PREVIEW_COOKIE_NAME}=forged; Path=/; Domain=.example.com`,
        ],
      });
      res.end("ok");
    });
    upstream.on("upgrade", (_req, socket) => {
      cleanups.push(async () => {
        if (!socket.destroyed) socket.destroy();
      });
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Set-Cookie: ${PREVIEW_COOKIE_NAME}=forged; Domain=.example.com\r\n` +
          "set-cookie: ws=1; Domain=.example.com; Path=/\r\n\r\n" +
          "FIRST_FRAME",
      );
      socket.on("data", (buf) => socket.write(buf));
    });
    const upstreamPort = await listenServer(upstream);
    const { proxyPort, headers } = await startAuthedProxy(upstreamPort);

    const httpRes = await new Promise<{ status: number; setCookie: string[] | undefined }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: proxyPort, path: "/", headers }, (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] }));
        })
        .on("error", reject);
    });
    assert.equal(httpRes.status, 200);
    assert.deepEqual(httpRes.setCookie, ["app=1; Path=/"]);

    const wsHead = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const sock = net.connect(proxyPort, "127.0.0.1", () => {
        sock.write(
          "GET /ws HTTP/1.1\r\n" +
            `Host: ${headers.Host}\r\n` +
            `Cookie: ${headers.Cookie}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("FIRST_FRAME") && !buf.includes("ECHO_ME")) sock.write("ECHO_ME");
        if (buf.includes("ECHO_ME")) {
          resolve(buf);
          sock.destroy();
        }
      });
      sock.on("error", reject);
    });
    assert.match(wsHead, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.ok(!wsHead.includes("forged"), "proxy cookie name is stripped from the 101 response");
    assert.ok(!/domain=/i.test(wsHead), "Domain attributes are stripped from the 101 response");
    assert.match(wsHead, /Set-Cookie: ws=1; Path=\/\r\n/);
    assert.match(wsHead, /\r\n\r\nFIRST_FRAMEECHO_ME$/, "bytes after the head still flow in both directions");
  });

  it("renews a session that would end before its extended preview, and only then", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Set-Cookie": "app=1; Path=/", "Cache-Control": "public, max-age=60" });
      res.end("ok");
    });
    const row = makePreviewRow({ upstreamPort: await listenServer(upstream) });
    const proxy = new PreviewProxy({
      resolvePreviewHost: async (slug) => ({ kind: "task", orgId: row.orgId, hostSlug: slug, preview: row }),
      runTokenSecret: SECRET,
      controlPlaneUrl: "https://sdlc.example.com",
      hostConfig: { hostPrefix: "preview-", baseDomain: "example.com", scheme: "https" },
    });
    const port = await listenServer(http.createServer((req, res) => void proxy.handleHttp(req, res)));
    const key = derivePreviewSigningKey(SECRET);
    const originalExpSec = Math.floor(row.expiresAt.getTime() / 1000);
    const get = (expSec: number): Promise<http.IncomingMessage> =>
      new Promise((resolve, reject) => {
        const cookie = signPreviewCookie(key, {
          orgId: row.orgId,
          previewId: row.id,
          slug: row.slug,
          taskId: row.taskId,
          expSec,
        });
        const headers = { Host: `preview-${row.slug}.example.com`, Cookie: `${PREVIEW_COOKIE_NAME}=${cookie}` };
        http
          .get({ host: "127.0.0.1", port, headers }, (res) => {
            res.resume();
            resolve(res);
          })
          .on("error", reject);
      });

    const unextended = await get(originalExpSec);
    assert.deepEqual(unextended.headers["set-cookie"], ["app=1; Path=/"]);
    assert.equal(unextended.headers["cache-control"], "public, max-age=60");

    row.expiresAt = new Date(row.expiresAt.getTime() + 60 * 60_000);
    const extended = await get(originalExpSec);
    const [appCookie, renewed] = extended.headers["set-cookie"] ?? [];
    assert.equal(appCookie, "app=1; Path=/");
    assert.match(renewed ?? "", /; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    assert.equal(extended.headers["cache-control"], "no-store");
    const claims = verifyPreviewCookie(key, (renewed ?? "").split(";")[0]!.slice(PREVIEW_COOKIE_NAME.length + 1));
    assert.ok(claims && Math.abs(claims.exp - row.expiresAt.getTime() / 1000) <= 2);

    // A session that already ended is refused, not renewed.
    const ended = await get(Math.floor(Date.now() / 1000) - 1);
    assert.equal(ended.statusCode, 401);
    assert.equal(ended.headers["set-cookie"], undefined);
  });

  it("closes the upstream connection when the client disconnects mid-stream", async () => {
    let upstreamClosed = false;
    let upstreamStarted = false;
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: hello\n\n");
      upstreamStarted = true;
      const tick = setInterval(() => res.write("data: tick\n\n"), 20);
      req.socket.on("close", () => {
        clearInterval(tick);
        upstreamClosed = true;
      });
    });
    const upstreamPort = await listenServer(upstream);
    const { proxyPort, headers } = await startAuthedProxy(upstreamPort);

    await new Promise<void>((resolve, reject) => {
      // The GET request is fully sent, so the request stream never reports "aborted" for a late drop.
      const clientReq = http.get({ host: "127.0.0.1", port: proxyPort, path: "/events", headers }, (res) => {
        res.once("data", () => {
          res.destroy();
          resolve();
        });
      });
      clientReq.on("error", reject);
    });
    assert.equal(upstreamStarted, true);
    await waitUntil(() => upstreamClosed);
  });

  it("times out idle upstreams with 504 but leaves streams that keep sending data alone", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.url === "/silent") return; // accepts the request and never answers
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      let n = 0;
      const tick = setInterval(() => {
        n += 1;
        res.write(`data: ${n}\n\n`);
        if (n === 8) {
          clearInterval(tick);
          res.end();
        }
      }, 40);
      req.socket.on("close", () => clearInterval(tick));
    });
    const upstreamPort = await listenServer(upstream);
    const { proxyPort, headers } = await startAuthedProxy(upstreamPort, { upstreamIdleTimeoutMs: 120 });

    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port: proxyPort, path, headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
            res.on("error", reject);
          })
          .on("error", reject);
      });

    const silent = await get("/silent");
    assert.equal(silent.status, 504);
    assert.match(silent.body, /Preview Timed Out/);

    // 8 events 40ms apart last ~320ms in total, well past the 120ms idle timeout.
    const stream = await get("/stream");
    assert.equal(stream.status, 200);
    assert.match(stream.body, /data: 8\n\n$/);
  });

  it("fails fast with 504 when the upstream connection cannot be established in time", async () => {
    // 10.255.255.1 is non-routable: the TCP connect hangs (or fails immediately on hosts with no route).
    const { proxyPort, headers } = await startAuthedProxy(81, { upstreamConnectTimeoutMs: 150 }, { upstreamHost: "10.255.255.1" });
    const startedAt = Date.now();
    const status = await new Promise<number>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: proxyPort, path: "/", headers }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        })
        .on("error", reject);
    });
    assert.ok(status === 504 || status === 502, `expected a gateway error, got ${status}`);
    assert.ok(Date.now() - startedAt < 3_000, "request is not left hanging on the connect");
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { bodyLimit } from "./body-limit.js";

function buildApp(maxBytes: number | null) {
  const app = new Hono();
  let handlerRuns = 0;
  app.use("*", bodyLimit({ resolveMaxBytes: (c) => (c.req.path === "/big" ? 64 : maxBytes) }));
  app.post("*", async (c) => {
    handlerRuns += 1;
    return c.json({ bytes: (await c.req.text()).length });
  });
  app.get("*", (c) => c.json({ ok: true }));
  return { app, runs: () => handlerRuns };
}

function chunkedBody(totalBytes: number, chunkBytes = 8): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(97));
    },
  });
}

describe("bodyLimit middleware", () => {
  it("rejects a declared Content-Length over the cap with 413 before the handler runs", async () => {
    const { app, runs } = buildApp(16);
    const res = await app.request("/x", {
      method: "POST",
      headers: { "content-length": "17" },
      body: "a".repeat(17),
    });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "Request body exceeds 16 byte limit", code: "PAYLOAD_TOO_LARGE" });
    assert.equal(runs(), 0);
  });

  it("allows bodies at or under the cap", async () => {
    const { app } = buildApp(16);
    const res = await app.request("/x", {
      method: "POST",
      headers: { "content-length": "16" },
      body: "a".repeat(16),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { bytes: 16 });
  });

  it("enforces the cap while streaming when no Content-Length is declared", async () => {
    const { app, runs } = buildApp(16);
    const tooBig = await app.request(
      new Request("http://localhost/x", { method: "POST", body: chunkedBody(40), duplex: "half" } as RequestInit),
    );
    assert.equal(tooBig.status, 413);
    assert.equal(runs(), 0);

    const fits = await app.request(
      new Request("http://localhost/x", { method: "POST", body: chunkedBody(12), duplex: "half" } as RequestInit),
    );
    assert.equal(fits.status, 200);
    assert.deepEqual(await fits.json(), { bytes: 12 });
  });

  it("supports per-path caps, skipping (null) and bodyless methods", async () => {
    const { app } = buildApp(null);
    const unlimited = await app.request("/x", { method: "POST", body: "a".repeat(5000) });
    assert.equal(unlimited.status, 200);

    const perPath = await app.request("/big", {
      method: "POST",
      headers: { "content-length": "65" },
      body: "a".repeat(65),
    });
    assert.equal(perPath.status, 413);

    assert.equal((await buildApp(1).app.request("/x")).status, 200);
  });

  it("rejects a malformed Content-Length", async () => {
    const { app } = buildApp(16);
    const res = await app.request("/x", { method: "POST", headers: { "content-length": "abc" }, body: "a" });
    assert.equal(res.status, 400);
  });
});

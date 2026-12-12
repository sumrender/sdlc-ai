import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { ConnectionDrainer } from "./shutdown-drain.js";

async function startServer(handler: http.RequestListener, drainer: ConnectionDrainer, longLivedPath?: string) {
  const server = http.createServer((req, res) => {
    drainer.track(req, res, { longLived: longLivedPath !== undefined && req.url === longLivedPath });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe("ConnectionDrainer (graceful shutdown)", () => {
  it("waits for an in-flight request to finish before reporting drained", async () => {
    const drainer = new ConnectionDrainer();
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { server, base } = await startServer((_req, res) => {
      started();
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("slow-done");
      }, 250);
    }, drainer);

    const pending = fetch(`${base}/slow`).then((r) => r.text());
    await startedPromise;
    assert.equal(drainer.inFlight, 1);

    const t0 = Date.now();
    const result = await drainer.drain(server, 5_000, 10);
    assert.equal(await pending, "slow-done", "the in-flight response must be delivered, not cut off");
    assert.deepEqual(result, { drained: true, abandoned: 0, closedLongLived: 0 });
    assert.ok(Date.now() - t0 >= 200, "drain waited for the handler");
    assert.equal(server.listening, false);
  });

  it("closes SSE streams and flagged long-lived connections immediately instead of awaiting them", async () => {
    const drainer = new ConnectionDrainer();
    let opened = 0;
    let bothOpen: () => void = () => undefined;
    const bothOpenPromise = new Promise<void>((resolve) => {
      bothOpen = resolve;
    });
    const { server, base } = await startServer(
      (req, res) => {
        res.writeHead(200, { "Content-Type": req.url === "/events" ? "text/event-stream" : "text/plain" });
        res.write(": connected\n\n");
        opened += 1;
        if (opened === 2) bothOpen();
        // Never ends on its own.
      },
      drainer,
      "/preview",
    );

    const readToEnd = async (path: string): Promise<string> => {
      const res = await fetch(`${base}${path}`);
      try {
        await res.text();
        return "ended";
      } catch {
        return "terminated";
      }
    };
    const sse = readToEnd("/events");
    const preview = readToEnd("/preview");
    await bothOpenPromise;

    const t0 = Date.now();
    const result = await drainer.drain(server, 10_000, 10);
    assert.ok(Date.now() - t0 < 2_000, "long-lived streams must not consume the drain timeout");
    assert.equal(result.drained, true);
    assert.equal(result.closedLongLived, 2);
    assert.notEqual(await sse, undefined);
    assert.notEqual(await preview, undefined);
  });

  it("gives up after the timeout and force-closes requests that never finish", async () => {
    const drainer = new ConnectionDrainer();
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { server, base } = await startServer(() => {
      started();
      // Handler hangs forever (POST => not classified as a long-lived stream).
    }, drainer);

    const hung = fetch(`${base}/hang`, { method: "POST", body: "x" }).then(
      () => "responded",
      () => "terminated",
    );
    await startedPromise;

    const t0 = Date.now();
    const result = await drainer.drain(server, 300, 10);
    const elapsed = Date.now() - t0;
    assert.equal(result.drained, false);
    assert.equal(result.abandoned, 1);
    assert.ok(elapsed >= 280 && elapsed < 3_000, `bounded by the timeout (took ${elapsed}ms)`);
    assert.equal(await hung, "terminated");
  });
});

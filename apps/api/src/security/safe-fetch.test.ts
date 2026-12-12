import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { HttpError } from "../errors.js";
import type { OutboundDnsLookupFn } from "./outbound-url.js";
import { createPinnedLookup, safeFetch } from "./safe-fetch.js";

describe("safeFetch (DNS-rebinding-safe outbound fetch)", () => {
  let server: http.Server;
  let port = 0;
  const seen: Array<{ method: string; url: string; host: string; body: string }> = [];

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          host: req.headers.host ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (req.url === "/redirect") {
          res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
          res.end();
          return;
        }
        if (req.url === "/gzip") {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
          res.end(zlib.gzipSync(JSON.stringify({ compressed: true })));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("pins the connection to the validated address and never resolves a second time", async () => {
    seen.length = 0;
    let lookups = 0;
    // First answer is the address that passes validation; a rebinding DNS server
    // would hand out the metadata address on the next query.
    const lookupFn: OutboundDnsLookupFn = async () => {
      lookups += 1;
      return lookups === 1
        ? [{ address: "127.0.0.1", family: 4 }]
        : [{ address: "169.254.169.254", family: 4 }];
    };

    const res = await safeFetch(
      `http://rebind.attacker.test:${port}/v1/models?x=1`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) },
      { allowLocalhost: true, lookupFn },
    );

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(lookups, 1, "hostname must be resolved exactly once");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.host, `rebind.attacker.test:${port}`, "Host header keeps the original hostname");
    assert.equal(seen[0]!.url, "/v1/models?x=1");
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.body, JSON.stringify({ a: 1 }));
  });

  it("does not reach a private address when DNS answers public first and private second", async () => {
    seen.length = 0;
    let lookups = 0;
    const lookupFn: OutboundDnsLookupFn = async () => {
      lookups += 1;
      // 203.0.113.0/24 is TEST-NET-3 (public range, never routed).
      return lookups === 1
        ? [{ address: "203.0.113.10", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };

    await assert.rejects(
      safeFetch(
        `http://rebind.attacker.test:${port}/secret`,
        { signal: AbortSignal.timeout(400) },
        { lookupFn },
      ),
    );
    assert.equal(lookups, 1, "the second (private) DNS answer must never be requested");
    assert.equal(seen.length, 0, "the loopback server must not receive the request");
  });

  it("rejects when any resolved address is private, before connecting", async () => {
    seen.length = 0;
    const lookupFn: OutboundDnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ];
    await assert.rejects(
      safeFetch(`http://mixed.attacker.test:${port}/`, {}, { lookupFn }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    assert.equal(seen.length, 0);
  });

  it("refuses redirects instead of following them", async () => {
    const lookupFn: OutboundDnsLookupFn = async () => [{ address: "127.0.0.1", family: 4 }];
    await assert.rejects(
      safeFetch(`http://redir.test:${port}/redirect`, {}, { allowLocalhost: true, lookupFn }),
      /redirect/i,
    );
  });

  it("transparently decodes gzip bodies like fetch does", async () => {
    const lookupFn: OutboundDnsLookupFn = async () => [{ address: "127.0.0.1", family: 4 }];
    const res = await safeFetch(`http://gz.test:${port}/gzip`, {}, { allowLocalhost: true, lookupFn });
    assert.equal(res.headers.get("content-encoding"), null);
    assert.deepEqual(await res.json(), { compressed: true });
  });

  it("validates the URL before delegating to an injected fetch stub", async () => {
    let called = 0;
    const fetchImpl: typeof fetch = async () => {
      called += 1;
      return new Response("ok");
    };
    await assert.rejects(
      safeFetch("http://169.254.169.254/latest/meta-data/", {}, { fetchImpl }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
    assert.equal(called, 0);
  });

  it("createPinnedLookup only ever answers with validated addresses", () => {
    const lookup = createPinnedLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    lookup("anything.example", { all: true }, (err, addresses) => {
      assert.equal(err, null);
      assert.deepEqual(addresses, [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ]);
    });
    lookup("anything.example", { family: 6 }, (err, address, family) => {
      assert.equal(err, null);
      assert.equal(address, "2606:2800:220:1:248:1893:25c8:1946");
      assert.equal(family, 6);
    });
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "../errors.js";
import { assertSafeOutboundUrl, type OutboundDnsLookupFn } from "./outbound-url.js";

function fakeLookup(addresses: string[]): OutboundDnsLookupFn {
  return async () =>
    addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
}

describe("assertSafeOutboundUrl", () => {
  it("rejects malformed URLs, non-HTTP(S) schemes, and embedded credentials", async () => {
    for (const bad of [
      "not-a-url",
      "ftp://example.com/file",
      "file:///etc/passwd",
      "gopher://127.0.0.1:6379/_INFO",
      "https://user:pass@example.com/hook",
      "https://token@example.com/hook",
    ]) {
      await assert.rejects(
        () => assertSafeOutboundUrl(bad, { lookupFn: fakeLookup(["93.184.216.34"]) }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
        `expected 400 for ${bad}`,
      );
    }
  });

  it("rejects cloud metadata hostnames and IPs even when allowLocalhost is true", async () => {
    const metadataUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://metadata.goog/computeMetadata/v1/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[0:0:0:0:0:ffff:169.254.170.2]/",
    ];

    for (const url of metadataUrls) {
      await assert.rejects(
        () => assertSafeOutboundUrl(url, { lookupFn: fakeLookup(["169.254.169.254"]) }),
        (err: unknown) => err instanceof HttpError && err.status === 403,
        `expected 403 for ${url}`,
      );
      await assert.rejects(
        () => assertSafeOutboundUrl(url, { allowLocalhost: true, lookupFn: fakeLookup(["169.254.169.254"]) }),
        (err: unknown) => err instanceof HttpError && err.status === 403,
        `expected 403 with allowLocalhost=true for ${url}`,
      );
    }
  });

  it("rejects private, loopback, CGNAT, multicast, and reserved IPv4/IPv6 literals", async () => {
    const blockedLiterals = [
      "http://0.0.0.0/",
      "http://10.0.0.1/",
      "http://10.255.255.254:8080/",
      "http://100.64.0.1/",
      "http://100.127.255.254/",
      "http://127.0.0.1:11434/",
      "http://127.1.2.3/",
      "http://localhost:11434/",
      "http://sub.localhost:3000/",
      "http://169.254.1.1/",
      "http://172.16.0.1/",
      "http://172.31.255.254/",
      "http://192.168.1.1/",
      "http://224.0.0.1/",
      "http://240.0.0.1/",
      "http://255.255.255.255/",
      "http://[::]/",
      "http://[::1]:11434/",
      "http://[fc00::1]/",
      "http://[fd12:3456:789a::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:10.0.0.1]/",
      "http://[::ffff:172.16.5.4]/",
      "http://[::ffff:192.168.1.50]/",
      "http://[::ffff:0a00:0001]/",
    ];

    for (const url of blockedLiterals) {
      await assert.rejects(
        () => assertSafeOutboundUrl(url, { lookupFn: fakeLookup(["127.0.0.1"]) }),
        (err: unknown) => err instanceof HttpError && err.status === 403,
        `expected 403 for ${url}`,
      );
    }
  });

  it("blocks DNS rebinding, .nip.io-style loopback resolution, and multi-A records with any private IP", async () => {
    await assert.rejects(
      () =>
        assertSafeOutboundUrl("https://evil.example.com/webhook", {
          lookupFn: fakeLookup(["10.0.0.5"]),
        }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );

    await assert.rejects(
      () =>
        assertSafeOutboundUrl("http://127.0.0.1.nip.io:8080/health", {
          lookupFn: fakeLookup(["127.0.0.1"]),
        }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );

    // Mixed public + private DNS answer must be rejected
    await assert.rejects(
      () =>
        assertSafeOutboundUrl("https://dual-dns.example.com/api", {
          lookupFn: fakeLookup(["93.184.216.34", "192.168.1.10"]),
        }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );

    // DNS resolving to IPv4-mapped IPv6 metadata address must be rejected
    await assert.rejects(
      () =>
        assertSafeOutboundUrl("https://rebind-v6.example.com/", {
          lookupFn: fakeLookup(["::ffff:169.254.169.254"]),
        }),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );
  });

  it("allows public IP literals and public DNS resolutions", async () => {
    const publicIp = await assertSafeOutboundUrl("https://93.184.216.34/v1");
    assert.equal(publicIp.hostname, "93.184.216.34");

    const publicV6 = await assertSafeOutboundUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/");
    assert.equal(publicV6.hostname, "[2606:2800:220:1:248:1893:25c8:1946]");

    const publicDomain = await assertSafeOutboundUrl("https://mcp.example.com/v1/mcp", {
      lookupFn: fakeLookup(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]),
    });
    assert.equal(publicDomain.toString(), "https://mcp.example.com/v1/mcp");

    // 172.32.0.1 and 100.128.0.1 are outside 172.16.0.0/12 and 100.64.0.0/10
    await assertSafeOutboundUrl("https://172.32.0.1/health");
    await assertSafeOutboundUrl("https://100.128.0.1/health");
  });

  it("skips loopback/private block only when allowLocalhost is true", async () => {
    const localIp = await assertSafeOutboundUrl("http://127.0.0.1:11434/v1", { allowLocalhost: true });
    assert.equal(localIp.hostname, "127.0.0.1");

    const localV6 = await assertSafeOutboundUrl("http://[::1]:11434/v1", { allowLocalhost: true });
    assert.equal(localV6.hostname, "[::1]");

    const localHost = await assertSafeOutboundUrl("http://localhost:11434/v1", {
      allowLocalhost: true,
      lookupFn: fakeLookup(["127.0.0.1"]),
    });
    assert.equal(localHost.hostname, "localhost");

    const privateLan = await assertSafeOutboundUrl("http://host.docker.internal:11434/v1", {
      allowLocalhost: true,
      lookupFn: fakeLookup(["192.168.65.254"]),
    });
    assert.equal(privateLan.hostname, "host.docker.internal");
  });
});

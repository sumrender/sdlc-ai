import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { OpenCodeServerManager } from "./opencode-server.js";
import { OutputTail } from "./output-tail.js";

describe("OutputTail", () => {
  it("drains a stream and keeps only the last maxChars characters", () => {
    const stream = new PassThrough();
    const tail = new OutputTail(10).attach(stream);
    stream.write("0123456789");
    stream.write(Buffer.from("abcdef", "utf8"));
    assert.equal(tail.text(), "6789abcdef");
  });

  it("decodes multi-byte characters split across chunks", () => {
    const stream = new PassThrough();
    const tail = new OutputTail().attach(stream);
    const bytes = Buffer.from("héllo", "utf8");
    stream.write(bytes.subarray(0, 2));
    stream.write(bytes.subarray(2));
    assert.equal(tail.text(), "héllo");
  });
});

describe("OpenCodeServerManager spawned process output", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeFakeOpencode(body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-fake-opencode-"));
    tempDirs.push(dir);
    const bin = path.join(dir, "fake-opencode.cjs");
    fs.writeFileSync(bin, `#!${process.execPath}\n${body}\n`, { encoding: "utf8", mode: 0o755 });
    return bin;
  }

  it("keeps draining stdout/stderr so a chatty `opencode serve` cannot deadlock on a full pipe", async () => {
    // Writes ~1MB to each pipe with blocking writes before it starts listening. Without
    // draining, the child blocks once the ~64KB pipe buffer fills and never becomes ready.
    const bin = writeFakeOpencode(`
const fs = require("node:fs");
const http = require("node:http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const chunk = "x".repeat(64 * 1024) + "\\n";
for (let i = 0; i < 16; i += 1) {
  fs.writeSync(1, chunk);
  fs.writeSync(2, chunk);
}
http.createServer((req, res) => {
  if (req.url === "/api/event") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": ok\\n\\n"); return; }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("{}");
}).listen(port, "127.0.0.1");
`);
    const mgr = new OpenCodeServerManager({ opencodeBin: bin, startupTimeoutMs: 10_000 });
    try {
      await mgr.ensureStarted();
      assert.match(mgr.serverUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await mgr.stop();
    }
  });

  it("includes the redacted stderr tail in the early-exit error", async () => {
    const bin = writeFakeOpencode(`
process.stderr.write("fatal: invalid opencode config (key=" + process.env.OPENCODE_SERVER_PASSWORD + ")\\n");
process.exit(3);
`);
    const mgr = new OpenCodeServerManager({
      opencodeBin: bin,
      password: "serve-password-must-not-leak",
      startupTimeoutMs: 10_000,
    });
    try {
      await assert.rejects(mgr.ensureStarted(), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /opencode serve exited unexpectedly \(code=3/);
        assert.match(err.message, /fatal: invalid opencode config/);
        assert.equal(err.message.includes("serve-password-must-not-leak"), false);
        return true;
      });
    } finally {
      await mgr.stop();
    }
  });
});

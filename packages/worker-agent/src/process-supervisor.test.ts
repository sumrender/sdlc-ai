import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ComponentSchema, VerifyConfigSchema } from "@sdlc-ai/shared";
import { withSupervisedProcesses } from "./process-supervisor.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(") ");
      const state = closeIdx >= 0 ? stat[closeIdx + 2] : undefined;
      if (state === "Z" || state === "X") {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return false;
      }
    }
  }

  return true;
}

describe("withSupervisedProcesses", () => {
  it("starts a detached HTTP process spawning a child, waits for readyUrl, and kills the whole process group in finally", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-proc-test-"));
    const pidFile = path.join(dir, "pids.json");
    const port = 43127;

    const serverScript = `
const http = require("node:http");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: child.pid, ci: process.env.CI ?? null }));

const server = http.createServer((_req, res) => {
  res.writeHead(200);
  res.end("ok");
});
server.listen(${port}, "127.0.0.1");
`;
    const scriptPath = path.join(dir, "server.cjs");
    fs.writeFileSync(scriptPath, serverScript, "utf8");

    const comp = ComponentSchema.parse({ id: "web", name: "Web" });
    const verify = VerifyConfigSchema.parse({
      runner: "generic",
      processes: [
        {
          name: "test-server",
          command: `node ${JSON.stringify(scriptPath)}`,
          readyUrl: `http://127.0.0.1:${port}`,
          readyTimeoutSec: 10,
        },
      ],
      tests: [{ name: "noop", command: "true" }],
    });

    const logs: string[] = [];
    let processLogPaths: readonly string[] = [];

    try {
      const recordedPids = await withSupervisedProcesses(
        dir,
        comp,
        verify,
        {},
        {},
        (line) => logs.push(line),
        async (logPaths) => {
          processLogPaths = logPaths;
          const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
            parent: number;
            child: number;
            ci: string | null;
          };
          assert.equal(pids.ci, null);
          assert.equal(isPidAlive(pids.parent), true);
          assert.equal(isPidAlive(pids.child), true);
          const resp = await fetch(`http://127.0.0.1:${port}`);
          assert.equal(resp.status, 200);
          return pids;
        },
      );

      assert.equal(isPidAlive(recordedPids.parent), false);
      assert.equal(isPidAlive(recordedPids.child), false);
    } finally {
      for (const lp of processLogPaths) {
        fs.rmSync(lp, { force: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws immediately with log tail if the process crashes before becoming ready", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-proc-crash-"));
    const comp = ComponentSchema.parse({ id: "web", name: "Web" });
    const verify = VerifyConfigSchema.parse({
      runner: "generic",
      processes: [
        {
          name: "crasher",
          command: "echo 'fatal startup boom' >&2; exit 42",
          readyCmd: "false",
          readyTimeoutSec: 5,
        },
      ],
      tests: [{ name: "noop", command: "true" }],
    });

    const capturedLogs: string[] = [];
    try {
      await assert.rejects(
        () =>
          withSupervisedProcesses(
            dir,
            comp,
            verify,
            {},
            {},
            () => undefined,
            async () => undefined,
            { onProcessLogs: (paths) => capturedLogs.push(...paths) },
          ),
        /exited prematurely.*fatal startup boom/s,
      );
    } finally {
      for (const lp of capturedLogs) {
        fs.rmSync(lp, { force: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills surviving background descendants in the process group even if the parent shell exits early", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-proc-orphan-"));
    const childPidFile = path.join(dir, "child.pid");
    const port = 43129;

    const bgScript = `
const http = require("node:http");
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
http.createServer((_req, res) => { res.writeHead(200); res.end("ok"); }).listen(${port}, "127.0.0.1");
`;
    const bgPath = path.join(dir, "bg.cjs");
    fs.writeFileSync(bgPath, bgScript, "utf8");

    const comp = ComponentSchema.parse({ id: "web", name: "Web" });
    const verify = VerifyConfigSchema.parse({
      runner: "generic",
      processes: [
        {
          name: "daemonizer",
          // Parent bash exits 0.5s after spawning background server (after readyUrl passes)
          command: `node ${JSON.stringify(bgPath)} & sleep 0.5`,
          readyUrl: `http://127.0.0.1:${port}`,
          readyTimeoutSec: 10,
        },
      ],
      tests: [{ name: "noop", command: "true" }],
    });

    const logs: string[] = [];
    let processLogPaths: readonly string[] = [];
    try {
      const childPid = await withSupervisedProcesses(
        dir,
        comp,
        verify,
        {},
        {},
        (line) => logs.push(line),
        async (logPaths) => {
          processLogPaths = logPaths;
          // Wait for parent `sleep 0.5` shell to exit so `proc.exited` is true while child lives
          await new Promise((r) => setTimeout(r, 700));
          const pid = Number(fs.readFileSync(childPidFile, "utf8").trim());
          assert.equal(isPidAlive(pid), true);
          return pid;
        },
      );
      assert.equal(isPidAlive(childPid), false);
    } finally {
      for (const lp of processLogPaths) {
        fs.rmSync(lp, { force: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams stdout and stderr lines live via onProcessLine and redacts secrets from both stream and log file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-proc-stream-"));
    const port = 43131;

    const serverScript = `
const http = require("node:http");
console.log("server-boot secret=" + process.env.API_SECRET);
console.error("warn-stderr secret=" + process.env.API_SECRET);
http.createServer((_req, res) => {
  console.log("hit-stdout");
  console.error("hit-stderr");
  res.writeHead(200);
  res.end("ok");
}).listen(${port}, "127.0.0.1");
`;
    const scriptPath = path.join(dir, "stream.cjs");
    fs.writeFileSync(scriptPath, serverScript, "utf8");

    const comp = ComponentSchema.parse({ id: "web", name: "Web" });
    const verify = VerifyConfigSchema.parse({
      runner: "generic",
      processes: [
        {
          name: "backend",
          command: `node ${JSON.stringify(scriptPath)}`,
          env: { API_SECRET: "${{ secrets.MY_SECRET }}" },
          readyUrl: `http://127.0.0.1:${port}`,
          readyTimeoutSec: 10,
        },
      ],
      tests: [{ name: "noop", command: "true" }],
    });

    const streamed: Array<{ name: string; stream: "stdout" | "stderr"; line: string }> = [];
    let processLogPaths: readonly string[] = [];

    try {
      await withSupervisedProcesses(
        dir,
        comp,
        verify,
        { MY_SECRET: "super-secret-value-123" },
        {},
        () => undefined,
        async (logPaths) => {
          processLogPaths = logPaths;
          await fetch(`http://127.0.0.1:${port}`);
          await new Promise((r) => setTimeout(r, 80));
        },
        {
          onProcessLine: (info) => streamed.push(info),
        },
      );

      assert.ok(streamed.some((e) => e.name === "backend" && e.stream === "stdout" && e.line.includes("server-boot secret=<REDACTED>")));
      assert.ok(streamed.some((e) => e.name === "backend" && e.stream === "stderr" && e.line.includes("warn-stderr secret=<REDACTED>")));
      assert.ok(streamed.some((e) => e.name === "backend" && e.stream === "stdout" && e.line === "hit-stdout"));
      assert.ok(streamed.some((e) => e.name === "backend" && e.stream === "stderr" && e.line === "hit-stderr"));
      assert.equal(streamed.some((e) => e.line.includes("super-secret-value-123")), false);

      const diskLog = fs.readFileSync(processLogPaths[0]!, "utf8");
      assert.equal(diskLog.includes("super-secret-value-123"), false);
      assert.match(diskLog, /server-boot secret=<REDACTED>/);
    } finally {
      for (const lp of processLogPaths) {
        fs.rmSync(lp, { force: true });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

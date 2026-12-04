import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ProjectConfigV3Schema, RunSpecSchema } from "@sdlc-ai/shared";
import type { AgentHarness } from "../harness/types.js";
import { resolvePreviewComponents, runPreviewStage, startPreviewTcpBridge } from "./preview.js";

const unusedHarness = {} as AgentHarness;

async function startTempHttpServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("preview stage", () => {
  it("resolves preview components cleanly via setupComponents, componentId, or all components", () => {
    const base = {
      version: 3 as const,
      components: [
        { id: "shared", name: "Shared" },
        { id: "api", name: "API", dependsOn: ["shared"] },
        { id: "web", name: "Web", dependsOn: ["api"] },
        { id: "docs", name: "Docs" },
      ],
      pipeline: [
        { id: "plan", kind: "PLANNING" as const, name: "Plan" },
        { id: "dev", kind: "DEVELOPMENT" as const, name: "Dev" },
      ],
    };

    const withComponentId = ProjectConfigV3Schema.parse({
      ...base,
      preview: {
        componentId: "web",
        processes: [{ name: "web", command: "true", readyUrl: "http://127.0.0.1:4000" }],
        expose: { port: 4000 },
      },
    });
    assert.deepEqual(
      resolvePreviewComponents(withComponentId).map((c) => c.id),
      ["shared", "api", "web"],
    );

    const withSetupComponents = ProjectConfigV3Schema.parse({
      ...base,
      preview: {
        componentId: "web",
        setupComponents: ["api"],
        processes: [{ name: "web", command: "true", readyUrl: "http://127.0.0.1:4000" }],
        expose: { port: 4000 },
      },
    });
    assert.deepEqual(
      resolvePreviewComponents(withSetupComponents).map((c) => c.id),
      ["shared", "api"],
    );

    const withDefaultAll = ProjectConfigV3Schema.parse({
      ...base,
      preview: {
        processes: [{ name: "web", command: "true", readyUrl: "http://127.0.0.1:4000" }],
        expose: { port: 4000 },
      },
    });
    assert.deepEqual(
      resolvePreviewComponents(withDefaultAll).map((c) => c.id),
      ["shared", "docs", "api", "web"],
    );
  });

  it("bridges TCP connections on 0.0.0.0:<bridgePort> to 127.0.0.1:<targetPort>", async () => {
    const backend = await startTempHttpServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.url}`);
    });
    const bridge = await startPreviewTcpBridge(backend.port, 0);
    try {
      const response = await fetch(`http://127.0.0.1:${bridge.port}/hello?a=1`);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "ok:/hello?a=1");
    } finally {
      await bridge.close();
      await backend.close();
    }
  });

  it("notifies previewReadyUrl, proxies traffic while running, and cancels cleanly on signal abort", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-preview-stage-"));
    try {
      const serverScript = path.join(repoDir, "server.mjs");
      fs.writeFileSync(
        serverScript,
        [
          'import http from "node:http";',
          'const port = Number(process.env.PREVIEW_PORT);',
          'const server = http.createServer((req, res) => {',
          '  res.writeHead(200, { "content-type": "text/plain" });',
          '  res.end("live-preview");',
          '});',
          'server.listen(port, "127.0.0.1");',
        ].join("\n"),
        "utf8",
      );

      // Reserve an ephemeral port by binding briefly.
      const portProbe = await startTempHttpServer((_req, res) => res.end());
      const targetPort = portProbe.port;
      await portProbe.close();

      const config = ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "web", name: "Web" }],
        pipeline: [
          { id: "plan", kind: "PLANNING", name: "Plan" },
          { id: "dev", kind: "DEVELOPMENT", name: "Dev" },
          { id: "human", kind: "HUMAN_REVIEW", name: "Human" },
        ],
        preview: {
          componentId: "web",
          processes: [
            {
              name: "web",
              command: `PREVIEW_PORT=${targetPort} node ${serverScript}`,
              readyUrl: `http://127.0.0.1:${targetPort}/`,
              readyTimeoutSec: 15,
            },
          ],
          expose: { port: targetPort },
        },
      });

      const spec = RunSpecSchema.parse({
        runId: "preview-run-1",
        runKind: "PREVIEW",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Feature preview", description: "" },
        config,
        gitProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/git",
        llmProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/llm",
        artifactUploadUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/artifacts",
        logUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/logs",
        completeUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/complete",
        previewReadyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-1/preview-ready",
      });

      const controller = new AbortController();
      const logs: string[] = [];
      let readyPayload: { targetPort: number; bridgePort: number } | undefined;
      let bridgedBody = "";

      const outcome = await runPreviewStage(
        {
          spec,
          runToken: "tok",
          repoDir,
          harness: unusedHarness,
          log: (line) => logs.push(line),
          signal: controller.signal,
        },
        {
          bridgePort: 0,
          notifyReady: async (_url, _token, payload) => {
            readyPayload = payload;
            const res = await fetch(`http://127.0.0.1:${payload.bridgePort}/`);
            bridgedBody = await res.text();
            controller.abort(new Error("stop requested"));
          },
        },
      );

      assert.equal((readyPayload as { targetPort: number; bridgePort: number } | undefined)?.targetPort, targetPort);
      assert.ok(((readyPayload as { targetPort: number; bridgePort: number } | undefined)?.bridgePort ?? 0) > 0);
      assert.equal(bridgedBody, "live-preview");
      assert.equal(outcome.status, "CANCELLED");
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("returns FAILED when a supervised preview process exits unexpectedly", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-preview-crash-"));
    try {
      const serverScript = path.join(repoDir, "crash.mjs");
      fs.writeFileSync(
        serverScript,
        [
          'import http from "node:http";',
          'const port = Number(process.env.PREVIEW_PORT);',
          'const server = http.createServer((_req, res) => res.end("up"));',
          'server.listen(port, "127.0.0.1");',
          'setTimeout(() => process.exit(42), 250);',
        ].join("\n"),
        "utf8",
      );

      const portProbe = await startTempHttpServer((_req, res) => res.end());
      const targetPort = portProbe.port;
      await portProbe.close();

      const config = ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "web", name: "Web" }],
        pipeline: [
          { id: "plan", kind: "PLANNING", name: "Plan" },
          { id: "dev", kind: "DEVELOPMENT", name: "Dev" },
          { id: "human", kind: "HUMAN_REVIEW", name: "Human" },
        ],
        preview: {
          processes: [
            {
              name: "web",
              command: `PREVIEW_PORT=${targetPort} node ${serverScript}`,
              readyUrl: `http://127.0.0.1:${targetPort}/`,
              readyTimeoutSec: 15,
            },
          ],
          expose: { port: targetPort },
        },
      });

      const spec = RunSpecSchema.parse({
        runId: "preview-run-crash",
        runKind: "PREVIEW",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Crash preview", description: "" },
        config,
        gitProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/git",
        llmProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/llm",
        artifactUploadUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/artifacts",
        logUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/logs",
        completeUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/complete",
        previewReadyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-crash/preview-ready",
      });

      const controller = new AbortController();
      const capturedLogs: Array<{ line: string; stream?: string; source?: string }> = [];
      const outcome = await runPreviewStage(
        {
          spec,
          runToken: "tok",
          repoDir,
          harness: unusedHarness,
          log: (line, stream, source) => capturedLogs.push({ line, stream, source }),
          signal: controller.signal,
        },
        {
          bridgePort: 0,
          notifyReady: async () => undefined,
        },
      );

      assert.equal(outcome.status, "FAILED");
      assert.equal(outcome.exitCode, 42);
      assert.match(outcome.error ?? "", /exited unexpectedly/i);
      assert.ok(
        capturedLogs.some(
          (entry) =>
            entry.source === "web" &&
            entry.stream === "stderr" &&
            /Preview process "web" exited unexpectedly/.test(entry.line),
        ),
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("streams live stdout and stderr lines tagged with process source while preview is running", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-preview-logs-"));
    try {
      const serverScript = path.join(repoDir, "app.mjs");
      fs.writeFileSync(
        serverScript,
        [
          'import http from "node:http";',
          'const port = Number(process.env.PREVIEW_PORT);',
          'console.log("booting-preview");',
          'const server = http.createServer((_req, res) => {',
          '  console.log("req-stdout");',
          '  console.error("req-stderr");',
          '  res.writeHead(200);',
          '  res.end("ok");',
          '});',
          'server.listen(port, "127.0.0.1");',
        ].join("\n"),
        "utf8",
      );

      const portProbe = await startTempHttpServer((_req, res) => res.end());
      const targetPort = portProbe.port;
      await portProbe.close();

      const config = ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "web", name: "Web" }],
        pipeline: [
          { id: "plan", kind: "PLANNING", name: "Plan" },
          { id: "dev", kind: "DEVELOPMENT", name: "Dev" },
          { id: "human", kind: "HUMAN_REVIEW", name: "Human" },
        ],
        preview: {
          processes: [
            {
              name: "frontend",
              command: `PREVIEW_PORT=${targetPort} node ${serverScript}`,
              readyUrl: `http://127.0.0.1:${targetPort}/`,
              readyTimeoutSec: 15,
            },
          ],
          expose: { port: targetPort },
        },
      });

      const spec = RunSpecSchema.parse({
        runId: "preview-run-logs",
        runKind: "PREVIEW",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Log preview", description: "" },
        config,
        gitProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/git",
        llmProxyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/llm",
        artifactUploadUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/artifacts",
        logUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/logs",
        completeUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/complete",
        previewReadyUrl: "http://127.0.0.1:4000/internal/runs/preview-run-logs/preview-ready",
      });

      const controller = new AbortController();
      const captured: Array<{ line: string; stream?: string; source?: string }> = [];

      const outcome = await runPreviewStage(
        {
          spec,
          runToken: "tok",
          repoDir,
          harness: unusedHarness,
          log: (line, stream, source) => captured.push({ line, stream, source }),
          signal: controller.signal,
        },
        {
          bridgePort: 0,
          notifyReady: async (_url, _token, payload) => {
            await fetch(`http://127.0.0.1:${payload.bridgePort}/`);
            await new Promise((r) => setTimeout(r, 80));
            controller.abort(new Error("stop requested"));
          },
        },
      );

      assert.equal(outcome.status, "CANCELLED");
      assert.ok(captured.some((e) => e.source === "frontend" && e.stream === "stdout" && e.line === "booting-preview"));
      assert.ok(captured.some((e) => e.source === "frontend" && e.stream === "stdout" && e.line === "req-stdout"));
      assert.ok(captured.some((e) => e.source === "frontend" && e.stream === "stderr" && e.line === "req-stderr"));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

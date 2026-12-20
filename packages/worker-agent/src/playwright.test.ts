import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ComponentSchema, VerifyConfigSchema } from "@sdlc-ai/shared";
import {
  appendCliArg,
  parsePlaywrightJsonReport,
  parsePlaywrightStdoutSummary,
  runPlaywrightVerify,
} from "./adapters/playwright.js";
import { runGenericVerify } from "./adapters/generic.js";
import { shellQuote } from "./shell.js";

describe("playwright adapter parsing", () => {
  it("parses Playwright JSON report stats totals", () => {
    const json = JSON.stringify({
      stats: {
        expected: 12,
        unexpected: 2,
        flaky: 1,
        skipped: 3,
        duration: 4521.8,
      },
    });
    assert.deepEqual(parsePlaywrightJsonReport(json), {
      passed: 13,
      failed: 2,
      skipped: 3,
      durationMs: 4522,
    });
  });

  it("parses nested Playwright suites when stats object is absent", () => {
    const json = JSON.stringify({
      suites: [
        {
          specs: [
            { tests: [{ status: "expected", results: [{ duration: 120 }] }] },
            { tests: [{ status: "unexpected", results: [{ duration: 300 }] }] },
          ],
          suites: [
            {
              specs: [{ tests: [{ status: "skipped", results: [{ duration: 0 }] }] }],
            },
          ],
        },
      ],
    });
    assert.deepEqual(parsePlaywrightJsonReport(json), {
      passed: 1,
      failed: 1,
      skipped: 1,
      durationMs: 420,
    });
  });

  it("falls back to stdout summary parsing and inserts -- only for npm commands (not pnpm)", () => {
    assert.deepEqual(parsePlaywrightStdoutSummary("  5 passed (12.3s)\n  1 failed\n  2 skipped"), {
      passed: 5,
      failed: 1,
      skipped: 2,
      durationMs: null,
    });
    assert.equal(appendCliArg("npm run test:e2e", "--reporter=list,json"), "npm run test:e2e -- --reporter=list,json");
    assert.equal(appendCliArg("pnpm test:e2e", "--reporter=list,json"), "pnpm test:e2e --reporter=list,json");
    assert.equal(
      appendCliArg("pnpm --filter web test:e2e", "--reporter=list,json"),
      "pnpm --filter web test:e2e --reporter=list,json",
    );
    assert.equal(appendCliArg("npx playwright test", "--reporter=list,json"), "npx playwright test --reporter=list,json");
  });

  it("sets SDLC_EXTERNAL_SERVER and PLAYWRIGHT_DISABLE_WEBSERVER when processes exist without forcing CI=1, and reads PLAYWRIGHT_JSON_OUTPUT_NAME", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-pw-test-"));
    try {
      const script = path.join(repo, "fake-pw.mjs");
      fs.writeFileSync(
        script,
        [
          'import fs from "node:fs";',
          'const out = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;',
          'if (process.env.CI === "1") process.exit(99);',
          'if (process.env.SDLC_EXTERNAL_SERVER !== "1") process.exit(98);',
          'if (process.env.PLAYWRIGHT_DISABLE_WEBSERVER !== "1") process.exit(97);',
          'fs.writeFileSync(out, JSON.stringify({ stats: { expected: 4, unexpected: 0, flaky: 1, skipped: 1, duration: 250 } }));',
        ].join("\n"),
        "utf8",
      );

      const comp = ComponentSchema.parse({ id: "web", name: "Web" });
      const verify = VerifyConfigSchema.parse({
        runner: "playwright",
        processes: [{ name: "web", command: "true", readyCmd: "true" }],
        tests: [{ name: "e2e", command: `node ${JSON.stringify(script)} --reporter=dot` }],
      });

      const res = await runPlaywrightVerify({
        runId: "run-pw-1",
        repoDir: repo,
        component: comp,
        verify,
        resolvedSecrets: {},
        globalEnv: {},
        artifactUploadUrl: "http://127.0.0.1:9/artifacts",
        runToken: "tok",
        log: () => undefined,
      });

      assert.equal(res.passed, true);
      assert.equal(res.testSummary.passed, 5);
      assert.equal(res.testSummary.failed, 0);
      assert.equal(res.testSummary.skipped, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("generates Playwright overlay config for video/trace capture, injects html reporter & filters, cleans up overlay, and uploads artifacts", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-pw-overlay-"));
    const uploaded: Array<{ name: string; type: string; contentType: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const name = decodeURIComponent(String(req.headers["x-artifact-name"] ?? ""));
        const type = String(req.headers["x-artifact-type"] ?? "REPORT");
        const contentType = String(req.headers["content-type"] ?? "application/octet-stream");
        uploaded.push({ name, type, contentType });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type,
            name,
            storageKey: `orgs/o/e2e-runs/r/${name}`,
            contentType,
            sizeBytes: Buffer.concat(chunks).byteLength,
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      fs.writeFileSync(path.join(repo, "playwright.config.mjs"), "export default { testDir: './e2e', use: { baseURL: 'http://127.0.0.1:3000' } };\n");
      const runnerScript = path.join(repo, "playwright-mock.mjs");
      fs.writeFileSync(
        runnerScript,
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'const args = process.argv.slice(2);',
          'const cfgArg = args.find((a) => a.startsWith("--config="));',
          'if (!cfgArg) throw new Error("missing --config overlay");',
          'if (!args.includes("--reporter=list,json,html")) throw new Error("missing html reporter");',
          'if (!args.includes("--grep=@smoke")) throw new Error("missing grep");',
          'if (!args.includes("e2e/checkout.spec.ts")) throw new Error("missing specPath");',
          'const cfgPath = cfgArg.slice("--config=".length);',
          'const loaded = (await import(pathToFileURL(cfgPath).href)).default;',
          'if (loaded.use.video !== "on" || loaded.use.trace !== "on") throw new Error("overlay capture mismatch");',
          'if (loaded.use.baseURL !== "http://127.0.0.1:3000") throw new Error("base config not preserved");',
          'fs.mkdirSync(path.join(process.cwd(), "playwright-report"), { recursive: true });',
          'fs.writeFileSync(path.join(process.cwd(), "playwright-report", "index.html"), "<html>ok</html>");',
          'fs.mkdirSync(path.join(process.cwd(), "test-results", "checkout"), { recursive: true });',
          'fs.writeFileSync(path.join(process.cwd(), "test-results", "checkout", "video.webm"), "webm");',
          'fs.writeFileSync(path.join(process.cwd(), "test-results", "checkout", "trace.zip"), "zip");',
          'fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ stats: { expected: 2, unexpected: 0, flaky: 0, skipped: 0, duration: 100 } }));',
        ].join("\n"),
      );

      const comp = ComponentSchema.parse({ id: "web", name: "Web" });
      const verify = VerifyConfigSchema.parse({
        runner: "playwright",
        tests: [{ name: "playwright", command: `node ${shellQuote(runnerScript)}` }],
      });

      const res = await runPlaywrightVerify({
        runId: "run-overlay-1",
        repoDir: repo,
        component: comp,
        verify,
        resolvedSecrets: {},
        globalEnv: {},
        artifactUploadUrl: `http://127.0.0.1:${port}/internal/runs/run-overlay-1/artifacts`,
        runToken: "tok",
        capture: { video: "on", trace: "on", htmlReport: true },
        grep: "@smoke",
        specPaths: ["e2e/checkout.spec.ts"],
        artifactPrefix: "web",
        log: () => undefined,
      });

      assert.equal(res.passed, true);
      assert.equal(res.testSummary.passed, 2);
      assert.equal(
        fs.readdirSync(repo).some((f) => f.startsWith(".sdlc-pw-overlay-")),
        false,
      );
      assert.ok(uploaded.some((a) => a.name === "web/playwright-report/index.html" && a.type === "REPORT"));
      assert.ok(uploaded.some((a) => a.name === "web/test-results/checkout/video.webm" && a.type === "VIDEO"));
      assert.ok(uploaded.some((a) => a.name === "web/test-results/checkout/trace.zip" && a.type === "TRACE"));

      // Generic verify also uploads artifactsDir
      const genericDir = path.join(repo, "custom-reports");
      fs.mkdirSync(genericDir, { recursive: true });
      fs.writeFileSync(path.join(genericDir, "summary.html"), "<html>custom</html>");
      const genericRes = await runGenericVerify({
        repoDir: repo,
        component: comp,
        tests: [{ name: "custom", command: "true" }],
        resolvedSecrets: {},
        globalEnv: {},
        artifactsDir: "custom-reports",
        artifactUploadUrl: `http://127.0.0.1:${port}/internal/runs/run-overlay-1/artifacts`,
        runToken: "tok",
        artifactPrefix: "api",
        log: () => undefined,
      });
      assert.equal(genericRes.passed, true);
      assert.ok(uploaded.some((a) => a.name === "api/custom-reports/summary.html" && a.type === "REPORT"));
    } finally {
      server.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

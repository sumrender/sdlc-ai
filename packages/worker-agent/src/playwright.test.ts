import assert from "node:assert/strict";
import fs from "node:fs";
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
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildOpenCodeConfig, extractJsonBlock, normalizeModel, OpenCodeHarness } from "./harness/opencode.js";

describe("OpenCodeHarness", () => {
  it("normalizes model names, isolates OPENCODE_CONFIG without touching repo opencode.json, cleans sdlc agent file, and falls back when session resume fails", async () => {
    assert.equal(normalizeModel("muse-spark-1.3"), "opencode/muse-spark-1.3");
    assert.equal(normalizeModel("anthropic/claude-sonnet"), "anthropic/claude-sonnet");

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-test-"));
    const repoOpenCodeJson = path.join(repo, "opencode.json");
    fs.writeFileSync(repoOpenCodeJson, '{"original":true}\n', "utf8");

    const invocations: Array<{
      args: readonly string[];
      configContent: string;
      configPath: string;
      agentMdDuringRun: string;
      disableModelsFetch?: string;
    }> = [];

    const harness = new OpenCodeHarness(async (_bin, args, opts) => {
      const configPath = opts?.env?.OPENCODE_CONFIG ?? "";
      const configContent = configPath ? fs.readFileSync(configPath, "utf8") : "";
      const agentMdDuringRun = fs.readFileSync(path.join(repo, ".opencode/agent/sdlc-reviewer-sec.md"), "utf8");
      invocations.push({
        args,
        configContent,
        configPath,
        agentMdDuringRun,
        disableModelsFetch: opts?.env?.OPENCODE_DISABLE_MODELS_FETCH,
      });

      if (args.includes("--session")) {
        return { exitCode: 1, stdout: "", stderr: "session not found", timedOut: false, cancelled: false, durationMs: 5 };
      }

      opts?.onLine?.(
        JSON.stringify({
          sessionID: "sess-new",
          part: { id: "p1", type: "text", text: 'Done with token tok-secret\n```json\n{"verdict":"PASS","findings":[]}\n```' },
        }),
        "stdout",
      );
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 10 };
    });

    const streamed: string[] = [];
    try {
      const res = await harness.run({
        runId: "run-oc-1",
        repoDir: repo,
        agentName: "sdlc-reviewer-sec",
        agentDescription: "Security reviewer",
        agentRolePrompt: "Review carefully",
        permissionMode: "read-only",
        model: "claude-sonnet-4",
        prompt: "Review diff",
        llmProxyUrl: "http://127.0.0.1:4000/worker/runs/run-oc-1/llm",
        runToken: "tok-secret",
        providers: { anthropic: {} },
        sessionId: "stale-session",
        timeoutMs: 10_000,
        onLine: (line) => streamed.push(line),
      });

      assert.equal(invocations.length, 2);
      assert.equal(invocations[0]?.args.includes("--session"), true);
      assert.equal(invocations[1]?.args.includes("--session"), false);
      assert.equal(invocations[0]?.args.includes("opencode/claude-sonnet-4"), true);
      assert.equal(invocations[0]?.disableModelsFetch, "1");

      const parsedCfg = JSON.parse(invocations[0]!.configContent) as {
        provider: Record<
          string,
          {
            npm?: string;
            options: { baseURL: string; apiKey: string };
            models?: Record<string, { options: { baseURL: string; apiKey: string } }>;
          }
        >;
      };
      assert.equal(
        parsedCfg.provider.opencode?.options.baseURL,
        "http://127.0.0.1:4000/worker/runs/run-oc-1/llm/opencode",
      );
      assert.equal(
        parsedCfg.provider.opencode?.models?.["claude-sonnet-4"]?.options.baseURL,
        "http://127.0.0.1:4000/worker/runs/run-oc-1/llm/opencode",
      );
      assert.equal(
        parsedCfg.provider.anthropic?.options.baseURL,
        "http://127.0.0.1:4000/worker/runs/run-oc-1/llm/anthropic",
      );
      assert.equal(parsedCfg.provider.opencode?.options.apiKey, "tok-secret");

      // Agent markdown was written with read-only permissions during execution and cleaned up afterwards
      assert.match(invocations[0]!.agentMdDuringRun, /edit: deny/);
      assert.equal(fs.existsSync(path.join(repo, ".opencode")), false);

      // Repo opencode.json untouched & temp config cleaned up
      assert.equal(fs.readFileSync(repoOpenCodeJson, "utf8"), '{"original":true}\n');
      assert.equal(fs.existsSync(invocations[0]!.configPath), false);

      // Secret redacted in output & streamed lines
      assert.equal(res.sessionId, "sess-new");
      assert.equal(res.text.includes("tok-secret"), false);
      assert.equal(res.text.includes("<REDACTED>"), true);
      assert.equal(streamed.some((l) => l.includes("tok-secret")), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("preserves existing tracked .opencode files and configures custom providers with @ai-sdk/openai-compatible", async () => {
    const cfg = buildOpenCodeConfig(
      "agnes/agnes-2.5-flash#fast",
      "http://127.0.0.1:4000/llm/",
      "tok-123",
      { agnes: { baseUrl: "https://apihub.agnes-ai.com/v1" } },
    );
    assert.equal(cfg.provider.agnes?.npm, "@ai-sdk/openai-compatible");
    assert.equal(cfg.provider.agnes?.options.baseURL, "http://127.0.0.1:4000/llm/agnes");
    assert.equal(cfg.provider.agnes?.models?.["agnes-2.5-flash"]?.options.baseURL, "http://127.0.0.1:4000/llm/agnes");
    assert.equal(cfg.provider.opencode?.npm, undefined);

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-tracked-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      fs.mkdirSync(path.join(repo, ".opencode/agent"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".opencode/opencode.json"), '{"keep":true}\n', "utf8");
      fs.writeFileSync(path.join(repo, ".opencode/agent/custom.md"), "custom agent\n", "utf8");
      execFileSync("git", ["add", ".opencode"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "track .opencode"], { cwd: repo });

      const harness = new OpenCodeHarness(async (_bin, _args, opts) => {
        opts?.onLine?.(JSON.stringify({ part: { id: "p1", type: "text", text: "ok" } }), "stdout");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 5 };
      });

      await harness.run({
        runId: "run-oc-tracked",
        repoDir: repo,
        agentName: "sdlc-planner",
        agentDescription: "Planner",
        agentRolePrompt: "Plan",
        permissionMode: "read-only",
        model: "agnes/agnes-2.5-flash",
        prompt: "Plan",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        runToken: "tok-123",
        timeoutMs: 5_000,
        onLine: () => undefined,
      });

      assert.equal(fs.existsSync(path.join(repo, ".opencode/agent/sdlc-planner.md")), false);
      assert.equal(fs.readFileSync(path.join(repo, ".opencode/opencode.json"), "utf8"), '{"keep":true}\n');
      assert.equal(fs.readFileSync(path.join(repo, ".opencode/agent/custom.md"), "utf8"), "custom agent\n");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("configures opencode-go as a built-in provider routed through llmProxyUrl/opencode-go", () => {
    const llmProxyUrl = "http://127.0.0.1:4000/internal/proxy/llm";
    const cfg = buildOpenCodeConfig("opencode-go/claude-haiku-5-5", llmProxyUrl, "run-jwt-secret");

    assert.equal(cfg.provider["opencode-go"]?.npm, undefined);
    assert.equal(cfg.provider["opencode-go"]?.options.baseURL, `${llmProxyUrl}/opencode-go`);
    assert.equal(cfg.provider["opencode-go"]?.options.apiKey, "run-jwt-secret");
    assert.deepEqual(cfg.provider["opencode-go"]?.models?.["claude-haiku-5-5"], {
      name: "claude-haiku-5-5",
      options: {
        baseURL: `${llmProxyUrl}/opencode-go`,
        apiKey: "run-jwt-secret",
      },
    });
  });

  it("extracts the final fenced JSON block or falls back to outer braces", () => {
    const fenced = 'preamble\n```json\n{"a":1}\n```\nmore\n```json\n{"verdict":"PASS","findings":[]}\n```';
    assert.deepEqual(extractJsonBlock(fenced), { verdict: "PASS", findings: [] });
    assert.deepEqual(extractJsonBlock('text {"plan":"step 1","question":null} end'), {
      plan: "step 1",
      question: null,
    });
    assert.equal(extractJsonBlock("no json here"), null);
  });
});

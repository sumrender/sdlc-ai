import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ProjectConfigV3Schema, type RunSpec } from "@sdlc-ai/shared";
import { RunControlMonitor } from "./control.js";
import { buildAgentMarkdown, buildOpenCodeConfig, extractJsonBlock, normalizeModel, OpenCodeHarness } from "./harness/opencode.js";
import { OpenCodeServerHarness, OpenCodeServerManager } from "./harness/opencode-server.js";
import { discoverRepoSkills } from "./harness/skills.js";
import type { HarnessChatEvent } from "./harness/types.js";
import { formatMcpToolsPromptHint, resolveStageMcpServers } from "./stages/common.js";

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
      assert.match(invocations[0]!.agentMdDuringRun, /question: deny/);
      assert.match(invocations[0]!.agentMdDuringRun, /external_directory: deny/);
      assert.match(invocations[0]!.agentMdDuringRun, /"git rev-parse\*": allow/);
      assert.match(invocations[0]!.agentMdDuringRun, /"git branch --show-current": allow/);
      assert.match(invocations[0]!.agentMdDuringRun, /"stat \*": allow/);
      assert.match(buildAgentMarkdown("Dev", "full", "Implement"), /question: deny/);
      assert.match(buildAgentMarkdown("Dev", "full", "Implement"), /external_directory: deny/);
      assert.match(buildAgentMarkdown("Planner", "read-only", "Plan"), /question: deny/);
      assert.match(buildAgentMarkdown("Planner", "read-only", "Plan"), /external_directory: deny/);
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

  it("handles pause/resume/steer segment loop, accumulates step usage, and falls back with git context if --session resume fails", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-pause-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["add", "app.ts"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n", "utf8");

      let pollStep = 0;
      let fakeNow = 0;
      const outerController = new AbortController();

      const control = new RunControlMonitor({
        runId: "run-pause-1",
        controlUrl: "http://127.0.0.1:4000/internal/runs/run-pause-1/control",
        stateUrl: "http://127.0.0.1:4000/internal/runs/run-pause-1/state",
        runToken: "tok",
        outerController,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (!url.endsWith("/control")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          pollStep += 1;
          if (pollStep === 1) {
            return new Response(
              JSON.stringify({
                controlState: "PAUSE_REQUESTED",
                commands: [
                  {
                    id: "c1",
                    agentRunId: "run-pause-1",
                    taskId: "t1",
                    seq: 1,
                    kind: "PAUSE",
                    message: null,
                    status: "PENDING",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              controlState: "PAUSED",
              commands: [
                {
                  id: "c2",
                  agentRunId: "run-pause-1",
                  taskId: "t1",
                  seq: 2,
                  kind: "STEER",
                  message: "Use strict Zod validation",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:02Z",
                },
              ],
            }),
            { status: 200 },
          );
        },
      });

      const promptsSeen: Array<{ args: readonly string[]; stdin: string }> = [];
      let ocCall = 0;
      const harness = new OpenCodeHarness(async (bin, args, opts) => {
        if (bin === "git") {
          return { exitCode: 0, stdout: args.includes("--short") ? " M app.ts\n" : " app.ts | 2 +-\n", stderr: "", timedOut: false, cancelled: false, durationMs: 2 };
        }
        ocCall += 1;
        promptsSeen.push({ args, stdin: opts?.stdin ?? "" });

        if (ocCall === 1) {
          opts?.onLine?.(JSON.stringify({ type: "step_start", sessionID: "ses_abc", part: { type: "step-start" } }), "stdout");
          opts?.onLine?.(
            JSON.stringify({
              type: "tool_use",
              sessionID: "ses_abc",
              part: { type: "tool", tool: "read", state: { status: "completed", input: { filePath: path.join(repo, "app.ts") } } },
            }),
            "stdout",
          );
          opts?.onLine?.(
            JSON.stringify({
              type: "step_finish",
              sessionID: "ses_abc",
              part: { type: "step-finish", cost: 0.001, tokens: { input: 200, output: 50, reasoning: 10, cache: { read: 0, write: 0 } } },
            }),
            "stdout",
          );
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_abc", part: { id: "p1", type: "text", text: "Started editing app.ts" } }), "stdout");
          await control.pollOnce();
          return { exitCode: 143, stdout: "", stderr: "", timedOut: false, cancelled: true, durationMs: 10 };
        }

        if (ocCall === 2) {
          // Simulate --session resume failing after hard interrupt -> triggers fresh-session fallback
          assert.equal(args.includes("--session"), true);
          return { exitCode: 1, stdout: "", stderr: "corrupt session", timedOut: false, cancelled: false, durationMs: 5 };
        }

        opts?.onLine?.(
          JSON.stringify({
            type: "step_finish",
            sessionID: "ses_fresh",
            part: { type: "step-finish", cost: 0.002, tokens: { input: 300, output: 80, reasoning: 0, cache: { read: 100, write: 0 } } },
          }),
          "stdout",
        );
        opts?.onLine?.(
          JSON.stringify({
            sessionID: "ses_fresh",
            part: { id: "p2", type: "text", text: "Finished with strict Zod validation." },
          }),
          "stdout",
        );
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 10 };
      });

      const lines: string[] = [];
      const res = await harness.run({
        runId: "run-pause-1",
        repoDir: repo,
        agentName: "sdlc-developer",
        agentDescription: "Dev",
        agentRolePrompt: "Develop",
        permissionMode: "full",
        model: "opencode/deepseek-v4.1-flash-free",
        prompt: "Implement feature X",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        runToken: "tok",
        timeoutMs: 30_000,
        control,
        onLine: (line) => lines.push(line),
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.sessionId, "ses_fresh");
      assert.equal(promptsSeen.length, 3);
      assert.match(promptsSeen[1]!.stdin, /Use strict Zod validation/);
      assert.equal(promptsSeen[2]!.args.includes("--session"), false);
      assert.match(promptsSeen[2]!.stdin, /Implement feature X/);
      assert.match(promptsSeen[2]!.stdin, /M app\.ts/);
      assert.match(promptsSeen[2]!.stdin, /Started editing app\.ts/);
      assert.match(promptsSeen[2]!.stdin, /Use strict Zod validation/);

      assert.ok(lines.includes("Read app.ts"));
      assert.equal(lines.some((l) => l.includes("[step]")), false);
      assert.deepEqual(res.usage, {
        inputTokens: 500,
        outputTokens: 130,
        reasoningTokens: 10,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        costUsd: 0.003,
        pricingTier: null,
      });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("deduplicates cumulative and incremental text/reasoning streaming deltas sharing part.id and redacts secrets in steer/tool/error lines", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-dedup-"));
    try {
      let pollCall = 0;
      const outerController = new AbortController();
      const control = new RunControlMonitor({
        runId: "run-dedup-1",
        controlUrl: "http://127.0.0.1:4000/internal/runs/run-dedup-1/control",
        stateUrl: "http://127.0.0.1:4000/internal/runs/run-dedup-1/state",
        runToken: "tok-run-secret",
        outerController,
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (!url.endsWith("/control")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          pollCall += 1;
          if (pollCall === 1) {
            // Arrives right as turn 1 exits 0 -> caught by end-of-turn takePendingInterruption!
            return new Response(
              JSON.stringify({
                controlState: "RUNNING",
                commands: [
                  {
                    id: "c-steer-eot",
                    agentRunId: "run-dedup-1",
                    taskId: "t1",
                    seq: 1,
                    kind: "PAUSE_AND_STEER",
                    message: "Follow guidance with tok-steer-secret",
                    status: "PENDING",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ controlState: "RUNNING", commands: [] }), { status: 200 });
        },
      });

      let turn = 0;
      const harness = new OpenCodeHarness(async (_bin, _args, opts) => {
        turn += 1;
        if (turn === 1) {
          // Cumulative reasoning deltas sharing r1
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "r1", type: "reasoning", text: "Step A" } }), "stdout");
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "r1", type: "reasoning", text: "Step A" } }), "stdout");
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "r1", type: "reasoning", text: "Step A\nStep B" } }), "stdout");

          // Cumulative text deltas sharing p1
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p1", type: "text", text: "Line 1" } }), "stdout");
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p1", type: "text", text: "Line 1\nLine 2" } }), "stdout");
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p1", type: "text", text: "Line 1\nLine 2" } }), "stdout");

          // Incremental text deltas sharing p2
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p2", type: "text", text: "Alpha " } }), "stdout");
          opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p2", type: "text", text: "Beta" } }), "stdout");

          // Duplicate tool event + secret in shell command
          opts?.onLine?.(
            JSON.stringify({
              type: "tool_use",
              part: { id: "t1", type: "tool", tool: "bash", state: { status: "completed", input: { command: "curl -H tok-steer-secret" } } },
            }),
            "stdout",
          );
          opts?.onLine?.(
            JSON.stringify({
              type: "tool_use",
              part: { id: "t1", type: "tool", tool: "bash", state: { status: "completed", input: { command: "curl -H tok-steer-secret" } } },
            }),
            "stdout",
          );
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 5 };
        }

        opts?.onLine?.(JSON.stringify({ sessionID: "ses_dedup", part: { id: "p3", type: "text", text: "Applied steer." } }), "stdout");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 5 };
      });

      const lines: string[] = [];
      const res = await harness.run({
        runId: "run-dedup-1",
        repoDir: repo,
        agentName: "sdlc-developer",
        agentDescription: "Dev",
        agentRolePrompt: "Develop",
        permissionMode: "full",
        model: "opencode/deepseek-v4.1-flash-free",
        prompt: "Do work",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        runToken: "tok-run-secret",
        secrets: ["tok-steer-secret"],
        timeoutMs: 10_000,
        control,
        onLine: (line) => lines.push(line),
      });

      assert.equal(turn, 2, "end-of-turn PAUSE_AND_STEER should trigger a second turn");
      assert.equal(lines.filter((l) => l === "Line 1").length, 1);
      assert.equal(lines.filter((l) => l === "Line 2").length, 1);
      assert.equal(lines.filter((l) => l === "Thinking: Step A").length, 1);
      assert.equal(lines.filter((l) => l === "Thinking: Step B").length, 1);
      assert.equal(lines.filter((l) => l.startsWith("$ curl -H")).length, 1);
      assert.ok(res.text.includes("Alpha Beta"));
      assert.ok(lines.some((l) => l.includes("⚡ Steer:") && l.includes("<REDACTED>")));
      assert.equal(lines.some((l) => l.includes("tok-steer-secret") || l.includes("tok-run-secret")), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("emits remote and local stdio MCP config under mcp.servers and resolves stage env secrets", () => {
    const emptyCfg = buildOpenCodeConfig("opencode/deepseek-v4.1-flash-free", "http://127.0.0.1:4000/llm", "tok-1");
    assert.equal(emptyCfg.mcp, undefined);

    const cfgWithMcp = buildOpenCodeConfig(
      "opencode/deepseek-v4.1-flash-free",
      "http://127.0.0.1:4000/llm",
      "tok-run",
      undefined,
      "http://127.0.0.1:4000/internal/proxy/mcp/",
      [
        { type: "remote", id: "figma", name: "Figma MCP", timeoutMs: 45_000 },
        {
          type: "local",
          id: "jira",
          name: "Jira stdio",
          command: ["npx", "-y", "@sooperset/mcp-atlassian"],
          cwd: ".",
          environment: { JIRA_API_TOKEN: "jira-sec-123" },
          timeoutMs: 20_000,
        },
      ],
    );
    assert.deepEqual(cfgWithMcp.mcp, {
      servers: {
        figma: {
          type: "remote",
          url: "http://127.0.0.1:4000/internal/proxy/mcp/figma",
          headers: { Authorization: "Bearer tok-run" },
          oauth: false,
          disabled: false,
          timeout: { startup: 45_000, catalog: 45_000, execution: 45_000 },
        },
        jira: {
          type: "local",
          command: ["npx", "-y", "@sooperset/mcp-atlassian"],
          cwd: ".",
          environment: { JIRA_API_TOKEN: "jira-sec-123" },
          disabled: false,
          timeout: { startup: 20_000, catalog: 20_000, execution: 20_000 },
        },
      },
    });

    const projectConfig = ProjectConfigV3Schema.parse({
      version: 3,
      agent: {
        mcpServers: [
          {
            type: "remote",
            id: "figma-ro",
            name: "Figma Read",
            url: "https://mcp.figma.com/mcp",
            stages: ["PLANNING", "AGENT_REVIEW"],
          },
          {
            type: "local",
            id: "jira-dev",
            name: "Jira Dev",
            command: ["npx", "-y", "@sooperset/mcp-atlassian"],
            env: { JIRA_API_TOKEN: "${{ secrets.JIRA_API_TOKEN }}" },
            stages: ["DEVELOPMENT"],
          },
          {
            type: "remote",
            id: "off-tools",
            url: "https://mcp.example.com/off",
            stages: ["PLANNING"],
            enabled: false,
          },
        ],
      },
      components: [{ id: "app", name: "App" }],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });

    const spec = {
      config: projectConfig,
      mcpProxyUrl: "http://host.docker.internal:3998/internal/proxy/mcp",
      resolvedSecrets: { JIRA_API_TOKEN: "jira-resolved-tok" },
    } as unknown as RunSpec;

    const planningMcp = resolveStageMcpServers(spec, "PLANNING");
    assert.deepEqual(
      planningMcp.map((s) => s.id),
      ["figma-ro"],
    );
    assert.match(formatMcpToolsPromptHint(planningMcp) ?? "", /`figma-ro` \(Figma Read\)/);
    assert.equal(formatMcpToolsPromptHint([]), null);

    const devMcp = resolveStageMcpServers(spec, "DEVELOPMENT");
    assert.equal(devMcp.length, 1);
    assert.equal(devMcp[0]?.type, "local");
    if (devMcp[0]?.type === "local") {
      assert.deepEqual(devMcp[0].environment, { JIRA_API_TOKEN: "jira-resolved-tok" });
    }

    const missingSecretSpec = {
      config: projectConfig,
      mcpProxyUrl: "http://host.docker.internal:3998/internal/proxy/mcp",
      resolvedSecrets: {},
    } as unknown as RunSpec;
    assert.throws(() => resolveStageMcpServers(missingSecretSpec, "DEVELOPMENT"), /JIRA_API_TOKEN/);
  });

  it("discovers repository skills/commands, emits structured chat events, and steers mid-turn without /interrupt", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-srv-"));
    try {
      fs.mkdirSync(path.join(repo, ".agents/skills/tdd"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, ".agents/skills/tdd/SKILL.md"),
        "---\nname: tdd\ndescription: Test-driven development\n---\nWrite failing tests first.\n",
        "utf8",
      );
      fs.mkdirSync(path.join(repo, ".opencode/commands"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, ".opencode/commands/verify.md"),
        "---\ndescription: Run full verification\n---\nRun checks\n",
        "utf8",
      );

      const discovered = discoverRepoSkills(repo);
      assert.equal(discovered.some((s) => s.name === "tdd" && s.kind === "skill"), true);
      assert.equal(discovered.some((s) => s.name === "verify" && s.kind === "command"), true);

      let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const encoder = new TextEncoder();
      const pushSse = (ev: Record<string, unknown>) => {
        sseController?.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      };

      const requests: Array<{ method: string; path: string; body: unknown }> = [];
      let interruptCount = 0;

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
        requests.push({ method, path: url.pathname, body });

        if (url.pathname === "/api/info") {
          return new Response(JSON.stringify({ version: "2.0.8" }), { status: 200 });
        }
        if (url.pathname === "/api/event") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
              init?.signal?.addEventListener(
                "abort",
                () => {
                  try {
                    controller.close();
                  } catch {
                    // ignore
                  }
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (url.pathname === "/api/skill") {
          return new Response(
            JSON.stringify({ data: [{ id: "code-review", name: "code-review", description: "Review PR" }] }),
            { status: 200 },
          );
        }
        if (url.pathname === "/api/command") {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (url.pathname === "/api/session" && method === "POST") {
          return new Response(JSON.stringify({ data: { id: "ses_live_1" } }), { status: 200 });
        }
        if (url.pathname === "/api/session/ses_live_1/interrupt") {
          interruptCount += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (
          url.pathname === "/api/session/ses_live_1/prompt" ||
          url.pathname === "/api/session/ses_live_1/command"
        ) {
          return new Response(JSON.stringify({ data: { id: "inbox_1" } }), { status: 200 });
        }
        if (url.pathname === "/api/debug/location") {
          return new Response("{}", { status: 200 });
        }
        return new Response("{}", { status: 200 });
      };

      const mgr = new OpenCodeServerManager({
        baseUrl: "http://127.0.0.1:14096",
        password: "secret",
        fetchImpl: mockFetch,
      });
      await mgr.ensureStarted();

      const skills = await mgr.listSkillsAndCommands(repo);
      assert.equal(skills.some((s) => s.name === "code-review" && s.kind === "skill"), true);
      assert.equal(skills.some((s) => s.name === "tdd" && s.kind === "skill"), true);
      assert.equal(skills.some((s) => s.name === "verify" && s.kind === "command"), true);

      const outerController = new AbortController();
      const reportedApplied: string[] = [];
      const control = new RunControlMonitor({
        runId: "run-live-1",
        stateUrl: "http://127.0.0.1:4000/state",
        runToken: "tok",
        outerController,
        fetch: async (_url, init) => {
          const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as { appliedCommandIds?: string[] }) : {};
          reportedApplied.push(...(parsed.appliedCommandIds ?? []));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      const chatEvents: HarnessChatEvent[] = [];
      const harness = new OpenCodeServerHarness(mgr);
      const runPromise = harness.run({
        runId: "run-live-1",
        repoDir: repo,
        agentName: "sdlc-developer",
        agentDescription: "Developer",
        agentRolePrompt: "Implement",
        permissionMode: "full",
        model: "opencode/deepseek-v4.1-flash-free",
        prompt: "Build feature",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        runToken: "tok-secret-val",
        timeoutMs: 10_000,
        control,
        onLine: () => undefined,
        onChatEvent: (ev) => chatEvents.push(ev),
      });

      // Wait until initial POST /api/session/ses_live_1/prompt is issued
      for (let i = 0; i < 40; i += 1) {
        if (requests.some((r) => r.path === "/api/session/ses_live_1/prompt")) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      // Emit reasoning, tool lifecycle, and assistant text
      pushSse({
        type: "session.reasoning.delta",
        data: { sessionID: "ses_live_1", assistantMessageID: "m1", ordinal: 0, delta: "Checking files" },
      });
      pushSse({
        type: "session.tool.input.started",
        data: { sessionID: "ses_live_1", id: "tool_1", name: "read" },
      });
      pushSse({
        type: "session.tool.called",
        data: { sessionID: "ses_live_1", id: "tool_1", name: "read", input: { filePath: path.join(repo, "src/a.ts") } },
      });
      pushSse({
        type: "session.tool.success",
        data: { sessionID: "ses_live_1", id: "tool_1", name: "read", output: "tok-secret-val ok" },
      });
      pushSse({
        type: "session.text.delta",
        data: { sessionID: "ses_live_1", assistantMessageID: "m1", ordinal: 1, delta: "Done " },
      });
      pushSse({
        type: "session.text.ended",
        data: { sessionID: "ses_live_1", assistantMessageID: "m1", ordinal: 1, text: "Done cleanly" },
      });

      // Mid-turn steer with skill (must NOT call /interrupt!)
      control.pushCommand({
        id: "cmd-steer-1",
        kind: "STEER",
        message: "Add unit test",
        delivery: "steer",
        skillName: "tdd",
        skillKind: "skill",
      });
      // Mid-turn slash command queued
      control.pushCommand({
        id: "cmd-cmd-2",
        kind: "STEER",
        message: "run all",
        delivery: "queue",
        skillName: "verify",
        skillKind: "command",
      });

      for (let i = 0; i < 40; i += 1) {
        if (requests.some((r) => r.path === "/api/session/ses_live_1/command")) break;
        await new Promise((r) => setTimeout(r, 10));
      }

      pushSse({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_live_1" },
      });

      const res = await runPromise;
      await mgr.stop();

      assert.equal(res.exitCode, 0);
      assert.equal(interruptCount, 0, "mid-turn steer/queue must not call /interrupt");
      assert.deepEqual(reportedApplied, ["cmd-steer-1", "cmd-cmd-2"]);

      const steerReq = requests.find(
        (r) =>
          r.path === "/api/session/ses_live_1/prompt" &&
          typeof r.body === "object" &&
          r.body !== null &&
          (r.body as { delivery?: string }).delivery === "steer",
      );
      assert.deepEqual(steerReq?.body, {
        text: "Add unit test",
        delivery: "steer",
        skills: [{ id: "tdd" }],
      });

      const cmdReq = requests.find((r) => r.path === "/api/session/ses_live_1/command");
      assert.deepEqual(cmdReq?.body, {
        name: "verify",
        text: "run all",
        delivery: "queue",
      });

      assert.equal(chatEvents.some((e) => e.kind === "thinking" && e.text === "Checking files"), true);
      const toolDone = chatEvents.find((e) => e.kind === "tool" && e.toolStatus === "completed");
      assert.equal(toolDone?.toolName, "read");
      assert.equal(toolDone?.toolOutput?.includes("tok-secret-val"), false);
      assert.equal(toolDone?.toolOutput?.includes("<REDACTED>"), true);
      assert.equal(chatEvents.some((e) => e.kind === "assistant" && e.text === "Done cleanly"), true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

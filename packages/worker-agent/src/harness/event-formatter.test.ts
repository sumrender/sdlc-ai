import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatOpenCodeEvent, relativizeRepoPath } from "./event-formatter.js";

const REPO_DIR = "/workspace/repo";

describe("formatOpenCodeEvent", () => {
  it("drops step_start and extracts structured usage from step_finish without emitting text", () => {
    const startRes = formatOpenCodeEvent(
      {
        type: "step_start",
        sessionID: "ses_1",
        part: { id: "prt_1", type: "step-start", snapshot: "abc" },
      },
      REPO_DIR,
    );
    assert.deepEqual(startRes, { lines: [], stepUsage: null });

    const finishRes = formatOpenCodeEvent(
      {
        type: "step_finish",
        sessionID: "ses_1",
        part: {
          id: "prt_2",
          type: "step-finish",
          reason: "tool-calls",
          cost: 0.0042,
          tokens: {
            input: 1500,
            output: 210,
            reasoning: 45,
            cache: { read: 900, write: 120 },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(finishRes.lines, []);
    assert.deepEqual(finishRes.stepUsage, {
      inputTokens: 1500,
      outputTokens: 210,
      reasoningTokens: 45,
      cacheReadTokens: 900,
      cacheWriteTokens: 120,
      costUsd: 0.0042,
    });
  });

  it("formats read, edit (with metadata diff counts), and write tools with relativized paths", () => {
    assert.equal(relativizeRepoPath("/workspace/repo/src/index.ts", REPO_DIR), "src/index.ts");
    assert.equal(relativizeRepoPath("/workspace/repo/", "/workspace/repo/"), ".");
    assert.equal(relativizeRepoPath("/workspace-other/foo.ts", "/workspace/"), "/workspace-other/foo.ts");
    assert.equal(relativizeRepoPath("/workspace/repo/..foo", REPO_DIR), "..foo");

    const readRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "/workspace/repo/apps/api/src/index.ts", offset: 10, limit: 40 },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(readRes.lines, [{ text: "Read apps/api/src/index.ts (lines 10-49)", stream: "stdout" }]);

    const editRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "edit",
          state: {
            status: "completed",
            input: { filePath: "/workspace/repo/packages/shared/src/domain.ts" },
            metadata: {
              metadata: {
                files: [{ filePath: "/workspace/repo/packages/shared/src/domain.ts", additions: 14, deletions: 3 }],
              },
            },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(editRes.lines, [{ text: "Edit packages/shared/src/domain.ts (+14/-3)", stream: "stdout" }]);

    const writeRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "write",
          state: {
            status: "completed",
            input: { filePath: "/workspace/repo/src/new.ts", content: "line1\nline2\nline3" },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(writeRes.lines, [{ text: "Write src/new.ts (3 lines)", stream: "stdout" }]);
  });

  it("detects shell exit 1 even when opencode reports status: completed", () => {
    const failedShell = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "pnpm --filter @sdlc-ai/api test\n" },
            output: "\nFAIL src/foo.test.ts: expected 1 to equal 2\n",
            metadata: { metadata: { exit: 1 } },
            time: { start: 1000, end: 2500 },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(failedShell.lines, [
      {
        text: "✗ $ pnpm --filter @sdlc-ai/api test (exit 1, 1.5s) — FAIL src/foo.test.ts: expected 1 to equal 2",
        stream: "stdout",
      },
    ]);

    const okShell = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "shell",
          state: {
            status: "completed",
            input: { command: "git status" },
            metadata: { metadata: { exit: 0 } },
            time: { start: 100, end: 250 },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(okShell.lines, [{ text: "$ git status (150ms)", stream: "stdout" }]);
  });

  it("formats glob, grep, task, and generic tools concisely", () => {
    const globRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "glob",
          state: {
            status: "completed",
            input: { pattern: "**/*.ts", path: "/workspace/repo/src" },
            output: "src/a.ts\nsrc/b.ts\n",
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(globRes.lines, [{ text: "Glob **/*.ts in src (2 files)", stream: "stdout" }]);

    const grepRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "grep",
          state: {
            status: "completed",
            input: { pattern: "TokenUsage", path: "/workspace/repo/packages/shared" },
            metadata: { matches: 5 },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(grepRes.lines, [{ text: 'Grep "TokenUsage" in packages/shared (5 matches)', stream: "stdout" }]);

    const taskRes = formatOpenCodeEvent(
      {
        type: "tool_use",
        part: {
          type: "tool",
          tool: "task",
          state: {
            status: "completed",
            input: { description: "Explore API routes" },
          },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(taskRes.lines, [{ text: "Subagent: Explore API routes", stream: "stdout" }]);
  });

  it("skips empty anthropic reasoning signature blocks and formats prose and error events", () => {
    const emptyReasoning = formatOpenCodeEvent(
      {
        type: "reasoning",
        part: {
          type: "reasoning",
          text: "   \n ",
          metadata: { anthropic: { signature: "EqoBCkY..." } },
        },
      },
      REPO_DIR,
    );
    assert.deepEqual(emptyReasoning.lines, []);

    const thinking = formatOpenCodeEvent(
      {
        type: "reasoning",
        part: { type: "reasoning", text: "Checking schema constraints first." },
      },
      REPO_DIR,
    );
    assert.deepEqual(thinking.lines, [{ text: "Thinking: Checking schema constraints first.", stream: "stdout" }]);

    const textRes = formatOpenCodeEvent(
      {
        type: "text",
        part: { type: "text", text: "Implemented the change.\n\nUpdated tests." },
      },
      REPO_DIR,
    );
    assert.deepEqual(textRes.lines, [
      { text: "Implemented the change.", stream: "stdout" },
      { text: "Updated tests.", stream: "stdout" },
    ]);

    const errRes = formatOpenCodeEvent(
      {
        type: "error",
        error: { data: { message: "Rate limit exceeded" } },
      },
      REPO_DIR,
    );
    assert.deepEqual(errRes.lines, [{ text: "✗ Error: Rate limit exceeded", stream: "stderr" }]);
  });
});

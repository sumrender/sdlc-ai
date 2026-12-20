import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCommand } from "./shell.js";

describe("runCommand output capping", () => {
  it("caps retained stdout/stderr and marks the truncation while still streaming lines", async () => {
    const lines: string[] = [];
    const res = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(5000) + '\\n'); process.stderr.write('b'.repeat(5000));"],
      { maxOutputChars: 100, onLine: (line) => lines.push(line) },
    );
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.startsWith("a".repeat(100)));
    assert.ok(res.stdout.endsWith("[output truncated]"));
    assert.ok(res.stdout.length < 200);
    assert.ok(res.stderr.startsWith("b".repeat(100)));
    assert.ok(res.stderr.endsWith("[output truncated]"));
    assert.ok(lines.some((line) => line.length === 5000));
  });

  it("keeps small outputs untouched", async () => {
    const res = await runCommand(process.execPath, ["-e", "process.stdout.write('hello')"]);
    assert.equal(res.stdout, "hello");
  });
});

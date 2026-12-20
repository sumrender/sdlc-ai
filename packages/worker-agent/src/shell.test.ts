import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCommand, runShell } from "./shell.js";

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

  it("retains full output by default so parsed/secret-scanned git output is never truncated", async () => {
    const size = 3 * 1024 * 1024;
    const res = await runCommand(process.execPath, ["-e", `process.stdout.write('x'.repeat(${size}) + 'TAIL')`]);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.length, size + 4);
    assert.ok(res.stdout.endsWith("TAIL"));
  });

  it("caps runShell output by default", async () => {
    const res = await runShell(`${JSON.stringify(process.execPath)} -e "process.stdout.write('y'.repeat(3 * 1024 * 1024))"`);
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.endsWith("[output truncated]"));
    assert.ok(res.stdout.length < 3 * 1024 * 1024);
  });

  it("keeps small outputs untouched", async () => {
    const res = await runCommand(process.execPath, ["-e", "process.stdout.write('hello')"]);
    assert.equal(res.stdout, "hello");
  });
});

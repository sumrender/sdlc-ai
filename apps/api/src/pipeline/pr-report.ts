import type { WorkerCommandResult } from "@sdlc-ai/shared";
import type { ArtifactRow, ReviewRow, TaskRow, TestRunRow } from "../db/schema.js";

export interface VerificationReportInput {
  stageName: string;
  componentId: string | null;
  testRun: TestRunRow;
  commandResults?: readonly WorkerCommandResult[];
  artifacts?: readonly ArtifactRow[];
  controlPlaneUrl?: string;
}

export function renderVerificationComment(input: VerificationReportInput): string {
  const { stageName, componentId, testRun, commandResults = [], artifacts = [], controlPlaneUrl } = input;
  const passed = testRun.status === "COMPLETED" && testRun.exitCode === 0;
  const badge = passed ? "PASSED" : "FAILED";
  const lines: string[] = [
    `### ${stageName}${componentId ? ` (\`${componentId}\`)` : ""} — **${badge}**`,
    "",
  ];

  const stats: string[] = [];
  if (testRun.passed != null) stats.push(`${testRun.passed} passed`);
  if (testRun.failed != null) stats.push(`${testRun.failed} failed`);
  if (testRun.skipped != null) stats.push(`${testRun.skipped} skipped`);
  if (testRun.durationMs != null) stats.push(`${(testRun.durationMs / 1000).toFixed(1)}s`);
  if (stats.length > 0) {
    lines.push(`**Summary:** ${stats.join(" · ")}`);
    lines.push("");
  }

  if (testRun.summaryMarkdown) {
    lines.push(testRun.summaryMarkdown);
    lines.push("");
  }

  if (commandResults.length > 0) {
    lines.push("| Check | Command | Exit | Duration | Result |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const cmd of commandResults) {
      const dur = cmd.durationMs != null ? `${(cmd.durationMs / 1000).toFixed(1)}s` : "—";
      const res = cmd.passed ? "PASS" : cmd.optional ? "WARN (optional)" : "FAIL";
      lines.push(`| ${escapeCell(cmd.name)} | \`${escapeCell(cmd.command)}\` | ${cmd.exitCode} | ${dur} | ${res} |`);
    }
    lines.push("");
  }

  if (testRun.generatedSpecPath) {
    lines.push(`- Generated coverage test: \`${testRun.generatedSpecPath}\``);
  }

  if (artifacts.length > 0 && controlPlaneUrl) {
    const base = controlPlaneUrl.replace(/\/+$/, "");
    lines.push("#### Artifacts");
    for (const art of artifacts.slice(0, 10)) {
      lines.push(`- [${art.name}](${base}/tasks/${testRun.taskId}/artifacts/${art.id}/content) (${art.type})`);
    }
    lines.push("");
  }

  if (testRun.error && !passed) {
    lines.push(`**Error:** ${testRun.error}`);
    lines.push("");
  }

  return lines.join("\n").trim();
}

export interface PrDescriptionInput {
  task: TaskRow;
  plan?: string | null;
  changedFiles?: readonly string[];
  commandResults?: readonly WorkerCommandResult[];
  controlPlaneUrl?: string;
}

export function renderPrDescription(input: PrDescriptionInput): string {
  const { task, plan, changedFiles = [], commandResults = [], controlPlaneUrl } = input;
  const lines: string[] = [];

  if (task.description.trim()) {
    lines.push(task.description.trim(), "");
  }

  if (task.issueNumber) {
    lines.push(`Closes #${task.issueNumber}`, "");
  }

  if (plan?.trim()) {
    lines.push("## Implementation Plan", "", plan.trim(), "");
  }

  if (changedFiles.length > 0) {
    lines.push("## Changed Files", "");
    for (const file of changedFiles.slice(0, 50)) {
      lines.push(`- \`${file}\``);
    }
    if (changedFiles.length > 50) {
      lines.push(`- _…and ${changedFiles.length - 50} more_`);
    }
    lines.push("");
  }

  if (commandResults.length > 0) {
    lines.push("## Checks", "");
    for (const cmd of commandResults) {
      lines.push(`- ${cmd.passed ? "[x]" : "[ ]"} \`${cmd.command}\` (exit ${cmd.exitCode})`);
    }
    lines.push("");
  }

  if (controlPlaneUrl) {
    const base = controlPlaneUrl.replace(/\/+$/, "");
    lines.push("---", `Managed by SDLC Control Plane: ${base}/tasks/${task.id}`);
  }

  return lines.join("\n").trim();
}

export function renderReviewsSummary(reviewRows: readonly ReviewRow[]): string {
  if (reviewRows.length === 0) return "No automated review findings.";
  const lines: string[] = [];
  for (const r of reviewRows) {
    lines.push(`#### Reviewer \`${r.reviewerId}\` — **${r.verdict}**`);
    if (r.findings.length === 0) {
      lines.push("- No findings.");
    } else {
      for (const f of r.findings) {
        const loc = f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : "";
        lines.push(`- **[${f.severity}]** ${f.message}${loc}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function escapeCell(val: string): string {
  return val.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

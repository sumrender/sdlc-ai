import type { WorkerCommandResult } from "@sdlc-ai/shared";
import type { ArtifactRow, E2eRunArtifactRow, E2eRunRow, TaskRow, TestRunRow } from "../db/schema.js";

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
      lines.push(
        `- [${art.name}](${base}/api/tasks/${testRun.taskId}/artifacts/${art.id}/content) (${art.type})`,
      );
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

export interface RecordedCheckSummary {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs?: number | null;
  optional?: boolean;
}

export function formatPipelineVerificationSummary(
  devChecks: readonly RecordedCheckSummary[],
  verifyRuns: readonly TestRunRow[],
): string | null {
  if (devChecks.length === 0 && verifyRuns.length === 0) return null;

  const lines: string[] = ["## Completed Pipeline Verification", ""];

  if (devChecks.length > 0) {
    lines.push("### Development Checks", "");
    lines.push("| Check | Command | Exit | Duration | Result |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const cmd of devChecks) {
      const dur = cmd.durationMs != null ? `${(cmd.durationMs / 1000).toFixed(1)}s` : "—";
      const res = cmd.passed ? "PASS" : cmd.optional ? "WARN (optional)" : "FAIL";
      lines.push(`| ${escapeCell(cmd.name)} | \`${escapeCell(cmd.command)}\` | ${cmd.exitCode} | ${dur} | ${res} |`);
    }
    lines.push("");
  }

  if (verifyRuns.length > 0) {
    lines.push("### Verification & Command Gate Stages", "");
    lines.push("| Stage | Component | Status | Counts | Exit | Duration |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const run of verifyRuns) {
      const counts: string[] = [];
      if (run.passed != null) counts.push(`${run.passed} passed`);
      if (run.failed != null) counts.push(`${run.failed} failed`);
      if (run.skipped != null) counts.push(`${run.skipped} skipped`);
      const dur = run.durationMs != null ? `${(run.durationMs / 1000).toFixed(1)}s` : "—";
      lines.push(
        `| \`${escapeCell(run.stageId)}\` | ${run.componentId ? `\`${escapeCell(run.componentId)}\`` : "—"} | ${escapeCell(run.status)} | ${counts.length > 0 ? counts.join(", ") : "—"} | ${run.exitCode ?? "—"} | ${dur} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

function escapeCell(val: string): string {
  return val.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export interface StandaloneE2eCommentInput {
  run: E2eRunRow;
  artifacts: readonly E2eRunArtifactRow[];
  controlPlaneUrl: string;
}

export function renderStandaloneE2eComment(input: StandaloneE2eCommentInput): string {
  const { run, artifacts, controlPlaneUrl } = input;
  const base = controlPlaneUrl.replace(/\/+$/, "");
  const passed = run.status === "COMPLETED" && run.exitCode === 0;
  const badge = passed ? "PASSED" : run.status;
  const lines: string[] = [
    "<!-- sdlc-ai-e2e -->",
    `### Standalone E2E (\`${run.componentIds.join(", ")}\`) — **${badge}**`,
    "",
  ];

  const stats: string[] = [];
  if (run.passed != null) stats.push(`${run.passed} passed`);
  if (run.failed != null) stats.push(`${run.failed} failed`);
  if (run.skipped != null) stats.push(`${run.skipped} skipped`);
  if (run.durationMs != null) stats.push(`${(run.durationMs / 1000).toFixed(1)}s`);
  if (stats.length > 0) {
    lines.push(`**Summary:** ${stats.join(" · ")}`);
  }
  lines.push(
    `**Ref:** \`${run.ref}\`${run.commitSha ? ` (\`${run.commitSha.slice(0, 8)}\`)` : ""} · [View E2E Run](${base}/e2e-runs/${run.id})`,
    "",
  );

  if (run.summaryMarkdown) {
    lines.push(run.summaryMarkdown, "");
  }

  if (run.commandResults.length > 0) {
    lines.push("| Suite | Command | Exit | Duration | Result |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const cmd of run.commandResults) {
      const dur = cmd.durationMs != null ? `${(cmd.durationMs / 1000).toFixed(1)}s` : "—";
      const res = cmd.passed ? "PASS" : cmd.optional ? "WARN (optional)" : "FAIL";
      lines.push(`| ${escapeCell(cmd.name)} | \`${escapeCell(cmd.command)}\` | ${cmd.exitCode} | ${dur} | ${res} |`);
    }
    lines.push("");
  }

  const reportArtifact = artifacts.find((a) => a.type === "REPORT" && /playwright-report\/index\.html$/i.test(a.name));
  if (reportArtifact) {
    const idx = reportArtifact.name.lastIndexOf("playwright-report/");
    const prefix = idx > 0 ? reportArtifact.name.slice(0, idx) : "";
    lines.push(`- [Playwright HTML Report](${base}/api/e2e-runs/${run.id}/report/${prefix}playwright-report/index.html)`);
  }
  for (const art of artifacts.filter((a) => a.type === "VIDEO" || a.type === "TRACE").slice(0, 10)) {
    lines.push(`- [${art.name}](${base}/api/e2e-runs/${run.id}/artifacts/${art.id}/content) (${art.type})`);
  }

  if (run.error && !passed) {
    lines.push("", `**Error:** ${run.error}`);
  }

  return lines.join("\n").trim();
}

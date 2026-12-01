import { matchesCheckFilter, type StageConfig } from "@sdlc-ai/shared";
import type { VcsCheckRun } from "../ports.js";

export const GITHUB_CHECKS_REF_PREFIX = "github-checks:";

export function isControlPlaneTestRunRef(ref: string | null | undefined): boolean {
  return Boolean(ref && ref.startsWith(GITHUB_CHECKS_REF_PREFIX));
}

export function extractHeadShaFromRef(ref: string | null | undefined): string | null {
  if (!ref || !ref.startsWith(GITHUB_CHECKS_REF_PREFIX)) return null;
  const sha = ref.slice(GITHUB_CHECKS_REF_PREFIX.length).trim();
  return sha.length > 0 ? sha : null;
}

export function describeGitHubChecksCommand(
  stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
): string {
  const parts: string[] = [];
  if (stage.include.length > 0) parts.push(`include: ${stage.include.join(", ")}`);
  if (stage.exclude.length > 0) parts.push(`exclude: ${stage.exclude.join(", ")}`);
  return parts.length > 0 ? `GitHub PR checks (${parts.join("; ")})` : "GitHub PR checks (all)";
}

export interface GitHubChecksEvaluation {
  state: "PENDING" | "PASSED" | "FAILED" | "TIMED_OUT";
  passed: number;
  failed: number;
  skipped: number;
  summaryMarkdown: string;
  error: string | null;
  feedback: string;
}

function isSkippedConclusion(conclusion: string | null): boolean {
  return conclusion === "skipped" || conclusion === "neutral";
}

function isPassedCheck(check: VcsCheckRun): boolean {
  return check.status === "completed" && check.conclusion === "success";
}

function isSkippedCheck(check: VcsCheckRun): boolean {
  return check.status === "completed" && isSkippedConclusion(check.conclusion);
}

function isFailedCheck(check: VcsCheckRun): boolean {
  return check.status === "completed" && !isPassedCheck(check) && !isSkippedCheck(check);
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function safeMdLink(url: string | null): string {
  if (!url) return "—";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `[Details](${url})`;
    }
  } catch {
    // Ignore invalid URL.
  }
  return "—";
}

export function evaluateGitHubChecks(
  checks: readonly VcsCheckRun[],
  stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  elapsedMs: number,
  headSha: string,
): GitHubChecksEvaluation {
  const matching = checks.filter((c) => matchesCheckFilter(c.name, stage.include, stage.exclude));
  const ignoredCount = checks.length - matching.length;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let pending = 0;

  const failedChecks: VcsCheckRun[] = [];
  for (const check of matching) {
    if (check.status !== "completed") {
      pending += 1;
    } else if (isPassedCheck(check)) {
      passed += 1;
    } else if (isSkippedCheck(check)) {
      skipped += 1;
    } else {
      failed += 1;
      failedChecks.push(check);
    }
  }

  let state: GitHubChecksEvaluation["state"];
  let error: string | null = null;

  if (matching.length === 0) {
    if (elapsedMs < stage.waitForAppearanceSec * 1000) {
      state = "PENDING";
    } else if (stage.requireAtLeastOne) {
      state = "FAILED";
      error = `No matching GitHub PR checks appeared for ${headSha.slice(0, 7)} within ${stage.waitForAppearanceSec}s`;
    } else {
      state = "PASSED";
    }
  } else if (pending > 0) {
    if (elapsedMs > stage.timeoutSec * 1000) {
      state = "TIMED_OUT";
      error = `GitHub PR checks timed out after ${stage.timeoutSec}s (${pending} still pending)`;
    } else {
      state = "PENDING";
    }
  } else if (failed > 0) {
    state = "FAILED";
    const names = failedChecks.map((c) => c.name).join(", ");
    error = `GitHub PR check(s) failed: ${names}`;
  } else {
    state = "PASSED";
  }

  const lines: string[] = [
    `### GitHub PR Checks (\`${headSha.slice(0, 7)}\`)`,
    "",
  ];

  if (matching.length === 0) {
    lines.push(
      state === "PENDING"
        ? `Waiting for matching GitHub PR check runs to register (grace window ${stage.waitForAppearanceSec}s)…`
        : "No matching GitHub PR check runs were reported.",
    );
  } else {
    lines.push("| Check | Status | Conclusion | Link |");
    lines.push("| --- | --- | --- | --- |");
    for (const c of matching) {
      lines.push(
        `| ${escapeMdCell(c.name)} | ${c.status} | ${escapeMdCell(c.conclusion ?? "pending")} | ${safeMdLink(c.htmlUrl)} |`,
      );
    }
  }

  if (ignoredCount > 0) {
    lines.push("");
    lines.push(`_${ignoredCount} non-matching or excluded check(s) ignored._`);
  }

  if (failedChecks.length > 0) {
    lines.push("");
    lines.push("#### Failure Details");
    for (const c of failedChecks) {
      lines.push(`- **${c.name}** (${c.conclusion ?? "failed"})${c.htmlUrl ? ` — ${c.htmlUrl}` : ""}`);
      if (c.title) lines.push(`  - Title: ${c.title}`);
      if (c.summary) {
        const excerpt = c.summary.trim().slice(0, 1500);
        if (excerpt) lines.push(`  - Summary: ${excerpt}`);
      }
      for (const ann of c.annotations.slice(0, 10)) {
        lines.push(`  - \`${ann.path}:${ann.startLine}\` [${ann.level}] ${ann.message}`);
      }
    }
  }

  const feedbackLines: string[] = [
    error ?? "GitHub PR checks failed.",
  ];
  if (failedChecks.length > 0) {
    feedbackLines.push("");
    feedbackLines.push("Failed GitHub PR checks:");
    for (const c of failedChecks) {
      feedbackLines.push(`- ${c.name} (${c.conclusion ?? "failed"})${c.htmlUrl ? `: ${c.htmlUrl}` : ""}`);
      if (c.title) feedbackLines.push(`  Title: ${c.title}`);
      if (c.summary) {
        const excerpt = c.summary.trim().slice(0, 2000);
        if (excerpt) feedbackLines.push(`  Summary:\n${excerpt}`);
      }
      for (const ann of c.annotations.slice(0, 15)) {
        feedbackLines.push(`  - ${ann.path}:${ann.startLine} [${ann.level}] ${ann.message}`);
      }
    }
  }

  return {
    state,
    passed,
    failed,
    skipped,
    summaryMarkdown: lines.join("\n"),
    error,
    feedback: feedbackLines.join("\n"),
  };
}

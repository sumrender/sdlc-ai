import {
  type WorkerCommandResult,
  extractSecretRefs,
  stageNeedsRuntimeEnv,
  type McpStageKind,
  type ProjectConfigV3,
  type RunKind,
  type StageConfig,
} from "@sdlc-ai/shared";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { type TestRunRow, tasks, type ReviewRow, type TaskRow } from "../../db/schema.js";
import { FORBIDDEN_WORKER_SECRET_NAMES, extractProviderSecretNames } from "../../execution/sandbox-manager.js";
import { renderBranchName } from "../../integrations/github.js";
import { tail } from "../tasks.js";
import { NON_SLOT_STAGE_KINDS, STAGE_KIND_TRAITS, stageSecretRefs } from "./stage-kinds.js";

export const GLOBAL_START_LOCK_KEY = 424_242;
export const MAX_BUFFERED_LOG_BYTES = 2 * 1024 * 1024;
/**
 * A Task that sat RUNNING this long with no active run, pending approval/question or in-flight
 * deployment has nothing left to drive it. Deliberately far above any gap between two pipeline steps.
 */
export const DEFAULT_STALLED_TASK_THRESHOLD_MS = 20 * 60_000;
/** Tasks in terminal board states older than this many rows are left out of the board list. */
export const MAX_BOARD_TERMINAL_TASKS = 200;
/** Keeps `IN (...)` lists far below PostgreSQL's 65,535 bind-parameter limit. */
export const IN_ARRAY_CHUNK_SIZE = 1_000;

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Stage kinds whose RUNNING / PAUSED Tasks hold an execution slot (see `activeTasksCondition`). */
export function stageKindHoldsSlot(stageKind: string): boolean {
  return !NON_SLOT_STAGE_KINDS.some((kind) => kind === stageKind);
}

export function taskHoldsSlot(task: Pick<TaskRow, "stageKind" | "status">): boolean {
  return stageKindHoldsSlot(task.stageKind) && (task.status === "RUNNING" || task.status === "PAUSED");
}

/**
 * Active tasks holding execution slots: executing stages (excl. `NON_SLOT_STAGE_KINDS`: TODO / DONE / DEPLOY)
 * in RUNNING or PAUSED status.
 */
export function activeTasksCondition() {
  return and(
    notInArray(tasks.stageKind, [...NON_SLOT_STAGE_KINDS]),
    inArray(tasks.status, ["RUNNING", "PAUSED"]),
  );
}

export function stageToMcpStage(stageKind: StageConfig["kind"], runKind?: RunKind): McpStageKind | null {
  return STAGE_KIND_TRAITS[stageKind].mcpStage(runKind);
}

/**
 * Filters decrypted project secrets so workers ONLY receive non-GitHub,
 * non-LLM, non-deploy, non-remote-MCP secrets explicitly referenced by
 * runtime/component/commandGate or active-stage local stdio MCP config.
 */
export function buildWorkerResolvedSecrets(
  config: ProjectConfigV3,
  stage: StageConfig,
  decryptedSecrets: Record<string, string>,
  runKind?: RunKind,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  if (stageNeedsRuntimeEnv(stage.kind)) {
    for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);
  }
  for (const comp of config.components) {
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.checks)) refs.add(name);
    for (const name of extractSecretRefs(comp.unitTests)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
    if (comp.verify) {
      for (const name of extractSecretRefs(comp.verify)) refs.add(name);
    }
  }
  for (const name of stageSecretRefs(stage)) refs.add(name);
  const activeMcpStage = stageToMcpStage(stage.kind, runKind);
  if (activeMcpStage) {
    for (const srv of config.agent.mcpServers) {
      if (srv.type === "local" && srv.enabled && srv.stages.includes(activeMcpStage)) {
        for (const name of extractSecretRefs(srv.env)) {
          refs.add(name);
        }
      }
    }
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

/**
 * Filters decrypted project secrets for ephemeral PREVIEW workers: allows
 * runtime/sidecar/component/preview secrets while blocking GitHub, LLM, deploy,
 * and remote-MCP credentials.
 */
export function buildPreviewResolvedSecrets(
  config: ProjectConfigV3,
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);
  for (const comp of config.components) {
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
  }
  if (config.preview) {
    for (const name of extractSecretRefs(config.preview)) refs.add(name);
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

export function nextRetryBranchName(
  currentBranch: string | null,
  taskId: string,
  title: string,
  template: string,
  issueNumber?: number | null,
): string {
  if (!currentBranch) {
    return renderBranchName(template, taskId, title, issueNumber);
  }
  const match = currentBranch.match(/^(.*)-r(\d+)$/);
  if (match?.[1] && match[2]) {
    const nextNum = Number.parseInt(match[2], 10) + 1;
    return `${match[1]}-r${nextNum}`;
  }
  return `${currentBranch}-r2`;
}


export function orConditions(conditions: ReturnType<typeof eq>[]) {
  const [only] = conditions;
  return conditions.length === 1 && only ? only : sql`(${sql.join(conditions, sql` OR `)})`;
}

export function formatReviewRejectFeedback(header: string, reviewRows: readonly ReviewRow[]): string {
  const findingsText = reviewRows
    .flatMap((r) =>
      r.findings.map(
        (f) =>
          `- [${r.reviewerId}] ${f.severity}: ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`,
      ),
    )
    .join("\n");
  return `${header || "Reviewer requested changes"}\n\nReviewer findings:\n${findingsText || "- (none)"}`;
}

export function formatFailureFeedback(
  stageName: string,
  run: TestRunRow,
  commandResults: readonly WorkerCommandResult[],
  error: string | null,
): string {
  const requiredFailed = commandResults.filter((c) => !c.passed && !c.optional);
  const failedCmds = requiredFailed.length > 0 ? requiredFailed : commandResults.filter((c) => !c.passed);
  const lines = [`Stage "${stageName}" failed:`];
  if (error) lines.push(error);
  for (const cmd of failedCmds) {
    lines.push(`- Command \`${cmd.command}\` (exit ${cmd.exitCode}): ${cmd.error ?? "failed"}`);
  }
  if (run.summaryMarkdown) {
    lines.push("", run.summaryMarkdown);
  }
  return tail(lines.join("\n"), 4_000);
}

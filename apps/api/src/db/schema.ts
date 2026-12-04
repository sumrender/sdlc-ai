import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  APPROVAL_STATUSES,
  ARTIFACT_TYPES,
  DEPLOYMENT_STATUSES,
  HUMAN_REVIEW_DECISIONS,
  MCP_TOKEN_ROLES,
  PREVIEW_STATUSES,
  QUESTION_STATUSES,
  RUN_STATUSES,
  SANDBOX_STATUSES,
  TASK_STATUSES,
  VERDICTS,
  type Finding,
  type PricingTier,
  type ProjectConfigV3,
  type RunCommandKind,
  type RunCommandStatus,
  type RunControlState,
} from "@sdlc-ai/shared";

export const taskStatusEnum = pgEnum("task_status", TASK_STATUSES);
export const runStatusEnum = pgEnum("run_status", RUN_STATUSES);
export const questionStatusEnum = pgEnum("question_status", QUESTION_STATUSES);
export const verdictEnum = pgEnum("verdict", VERDICTS);
export const humanReviewDecisionEnum = pgEnum("human_review_decision", HUMAN_REVIEW_DECISIONS);
export const approvalStatusEnum = pgEnum("approval_status", APPROVAL_STATUSES);
export const deploymentStatusEnum = pgEnum("deployment_status", DEPLOYMENT_STATUSES);
export const artifactTypeEnum = pgEnum("artifact_type", ARTIFACT_TYPES);
export const previewStatusEnum = pgEnum("preview_status", PREVIEW_STATUSES);
export const sandboxStatusEnum = pgEnum("sandbox_status", SANDBOX_STATUSES);
export const mcpTokenRoleEnum = pgEnum("mcp_token_role", MCP_TOKEN_ROLES);

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  defaultBranch: text("default_branch").notNull().default("main"),
  config: jsonb("config").$type<ProjectConfigV3>().notNull(),
  configHash: text("config_hash").notNull(),
  maxConcurrentTasks: integer("max_concurrent_tasks").notNull().default(3),
  archivedAt: ts("archived_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const projectSecrets = pgTable(
  "project_secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    hint: text("hint").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("project_secrets_project_name_key").on(t.projectId, t.name)],
);

// One owner per PR / branch within a Project: composite partial unique indexes
// (NULLs never conflict). Scoping by projectId lets two Projects track PR #12
// or identical branch names independently without colliding.
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    stageId: text("stage_id").notNull().default("TODO"),
    stageKind: text("stage_kind").notNull().default("TODO"),
    stageVisit: integer("stage_visit").notNull().default(1),
    status: taskStatusEnum("status").notNull().default("READY"),
    rejectCounts: jsonb("reject_counts").$type<Record<string, number>>().notNull().default({}),
    plan: text("plan"),
    issueNumber: integer("issue_number"),
    issueUrl: text("issue_url"),
    branchName: text("branch_name"),
    pullRequestNumber: integer("pull_request_number"),
    pullRequestUrl: text("pull_request_url"),
    mergedCommitSha: text("merged_commit_sha"),
    pendingFeedback: text("pending_feedback"),
    error: text("error"),
    // Config rev (sha256) and config snapshot active when the task started.
    configHash: text("config_hash"),
    configSnapshot: jsonb("config_snapshot").$type<ProjectConfigV3 | null>(),
    stageEnteredAt: ts("stage_entered_at").notNull().defaultNow(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("tasks_stage_kind_idx").on(t.stageKind),
    index("tasks_project_stage_idx").on(t.projectId, t.stageId),
    uniqueIndex("tasks_project_pull_request_number_key")
      .on(t.projectId, t.pullRequestNumber)
      .where(sql`${t.pullRequestNumber} is not null`),
    uniqueIndex("tasks_project_branch_name_key")
      .on(t.projectId, t.branchName)
      .where(sql`${t.branchName} is not null`),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    agent: text("agent").notNull(),
    reviewerId: text("reviewer_id"),
    componentId: text("component_id"),
    status: runStatusEnum("status").notNull().default("QUEUED"),
    controlState: text("control_state").$type<RunControlState>().notNull().default("RUNNING"),
    pausedAt: ts("paused_at"),
    totalPausedMs: integer("total_paused_ms").notNull().default(0),
    attempt: integer("attempt").notNull().default(1),
    opencodeSessionId: text("opencode_session_id"),
    model: text("model").notNull(),
    executionRef: text("execution_ref"),
    sandboxId: uuid("sandbox_id").references(() => taskSandboxes.id, { onDelete: "set null" }),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    reasoningTokens: integer("reasoning_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    proxyInputTokens: integer("proxy_input_tokens").notNull().default(0),
    proxyOutputTokens: integer("proxy_output_tokens").notNull().default(0),
    proxyReasoningTokens: integer("proxy_reasoning_tokens").notNull().default(0),
    proxyCacheReadTokens: integer("proxy_cache_read_tokens").notNull().default(0),
    proxyCacheWriteTokens: integer("proxy_cache_write_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd"),
    pricingTier: text("pricing_tier").$type<PricingTier | null>(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    exitCode: integer("exit_code"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("agent_runs_task_stage_idx").on(t.taskId, t.stageId, t.stageVisit)],
);

export const agentRunCommands = pgTable(
  "agent_run_commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<RunCommandKind>().notNull(),
    message: text("message"),
    status: text("status").$type<RunCommandStatus>().notNull().default("PENDING"),
    createdAt: ts("created_at").notNull().defaultNow(),
    ackedAt: ts("acked_at"),
    appliedAt: ts("applied_at"),
  },
  (t) => [
    uniqueIndex("agent_run_commands_run_seq_key").on(t.agentRunId, t.seq),
    index("agent_run_commands_run_status_idx").on(t.agentRunId, t.status),
  ],
);

export const testRuns = pgTable(
  "test_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    componentId: text("component_id"),
    command: text("command").notNull().default(""),
    status: runStatusEnum("status").notNull().default("QUEUED"),
    attempt: integer("attempt").notNull().default(1),
    executionRef: text("execution_ref"),
    sandboxId: uuid("sandbox_id").references(() => taskSandboxes.id, { onDelete: "set null" }),
    exitCode: integer("exit_code"),
    passed: integer("passed"),
    failed: integer("failed"),
    skipped: integer("skipped"),
    durationMs: integer("duration_ms"),
    output: text("output"),
    summaryMarkdown: text("summary_markdown"),
    error: text("error"),
    coverageChecked: boolean("coverage_checked").notNull().default(false),
    generatedSpecPath: text("generated_spec_path"),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("test_runs_task_stage_idx").on(t.taskId, t.stageId, t.stageVisit)],
);

export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    options: jsonb("options").$type<string[]>(),
    status: questionStatusEnum("status").notNull().default("PENDING"),
    answer: text("answer"),
    createdAt: ts("created_at").notNull().defaultNow(),
    answeredAt: ts("answered_at"),
  },
  (t) => [index("questions_task_id_idx").on(t.taskId)],
);

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    agentRunId: uuid("agent_run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    reviewerId: text("reviewer_id").notNull(),
    verdict: verdictEnum("verdict").notNull(),
    findings: jsonb("findings").$type<Finding[]>().notNull().default([]),
    humanDecision: humanReviewDecisionEnum("human_decision"),
    humanComment: text("human_comment"),
    humanDecidedAt: ts("human_decided_at"),
    humanEdited: boolean("human_edited").notNull().default(false),
    originalVerdict: verdictEnum("original_verdict"),
    originalFindings: jsonb("original_findings").$type<Finding[]>(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("reviews_task_id_idx").on(t.taskId)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    status: approvalStatusEnum("status").notNull().default("PENDING"),
    feedback: text("feedback"),
    createdAt: ts("created_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
  },
  (t) => [index("approvals_task_id_idx").on(t.taskId)],
);

export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    targetId: text("target_id").notNull(),
    componentId: text("component_id").notNull(),
    provider: text("provider").notNull(),
    commitSha: text("commit_sha").notNull(),
    providerRef: text("provider_ref"),
    status: deploymentStatusEnum("status").notNull().default("PENDING"),
    url: text("url"),
    error: text("error"),
    lastPolledAt: ts("last_polled_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("deployments_task_id_idx").on(t.taskId)],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    stageId: text("stage_id").notNull(),
    agentRunId: uuid("agent_run_id").references(() => agentRuns.id, { onDelete: "cascade" }),
    testRunId: uuid("test_run_id").references(() => testRuns.id, { onDelete: "cascade" }),
    type: artifactTypeEnum("type").notNull(),
    name: text("name").notNull(),
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull().default("application/octet-stream"),
    sizeBytes: integer("size_bytes"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("artifacts_task_id_idx").on(t.taskId)],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("events_task_created_idx").on(t.taskId, t.createdAt)],
);

export const ecsTaskDefinitions = pgTable("ecs_task_definitions", {
  shapeHash: text("shape_hash").primaryKey(),
  family: text("family").notNull(),
  arn: text("arn").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const taskSandboxes = pgTable(
  "task_sandboxes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: sandboxStatusEnum("status").notNull().default("STARTING"),
    executionRef: text("execution_ref"),
    configHash: text("config_hash").notNull(),
    workspaceHeadSha: text("workspace_head_sha"),
    setupComponentIds: jsonb("setup_component_ids").$type<string[]>().notNull().default([]),
    idleTimeoutSec: integer("idle_timeout_sec").notNull().default(1200),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    startedAt: ts("started_at").notNull().defaultNow(),
    stoppedAt: ts("stopped_at"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("task_sandboxes_task_idx").on(t.taskId),
    index("task_sandboxes_status_idx").on(t.status),
    uniqueIndex("task_sandboxes_active_task_key")
      .on(t.taskId)
      .where(sql`${t.status} in ('STARTING', 'ACTIVE', 'IDLE')`),
  ],
);

export const taskPreviews = pgTable(
  "task_previews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    slug: text("slug").notNull().unique(),
    status: previewStatusEnum("status").notNull().default("STARTING"),
    isMain: boolean("is_main").notNull().default(false),
    promotedAt: ts("promoted_at"),
    branchName: text("branch_name").notNull(),
    commitSha: text("commit_sha"),
    executionRef: text("execution_ref"),
    sandboxId: uuid("sandbox_id").references(() => taskSandboxes.id, { onDelete: "set null" }),
    upstreamHost: text("upstream_host"),
    upstreamPort: integer("upstream_port"),
    targetPort: integer("target_port").notNull(),
    exposePath: text("expose_path").notNull().default("/"),
    rewriteHost: boolean("rewrite_host").notNull().default(true),
    ttlMinutes: integer("ttl_minutes").notNull().default(30),
    expiresAt: ts("expires_at").notNull(),
    startedAt: ts("started_at"),
    readyAt: ts("ready_at"),
    stoppedAt: ts("stopped_at"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("task_previews_task_created_idx").on(t.taskId, t.createdAt),
    index("task_previews_status_expires_idx").on(t.status, t.expiresAt),
    uniqueIndex("task_previews_project_main_key")
      .on(t.projectId)
      .where(sql`${t.isMain} = true`),
  ],
);

export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    role: mcpTokenRoleEnum("role").notNull().default("write"),
    projectIds: jsonb("project_ids").$type<string[] | null>().default(null),
    expiresAt: ts("expires_at"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("mcp_tokens_created_at_idx").on(t.createdAt)],
);

export type ProjectRow = typeof projects.$inferSelect;
export type ProjectSecretRow = typeof projectSecrets.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentRunCommandRow = typeof agentRunCommands.$inferSelect;
export type TestRunRow = typeof testRuns.$inferSelect;
export type QuestionRow = typeof questions.$inferSelect;
export type ReviewRow = typeof reviews.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;
export type DeploymentRow = typeof deployments.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type EcsTaskDefinitionRow = typeof ecsTaskDefinitions.$inferSelect;
export type TaskSandboxRow = typeof taskSandboxes.$inferSelect;
export type NewTaskSandboxRow = typeof taskSandboxes.$inferInsert;
export type TaskPreviewRow = typeof taskPreviews.$inferSelect;
export type McpTokenRow = typeof mcpTokens.$inferSelect;

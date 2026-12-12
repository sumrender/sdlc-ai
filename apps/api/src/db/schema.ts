import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  foreignKey,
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
  ORG_MEMBER_ROLES,
  PREVIEW_STATUSES,
  QUESTION_STATUSES,
  RUN_STATUSES,
  SANDBOX_STATUSES,
  TASK_STATUSES,
  VERDICTS,
  type AgentChatItemKind,
  type AgentChatRole,
  type AgentChatToolStatus,
  type AgentSkillDto,
  type AgentSkillKind,
  type ChatDeliveryMode,
  type E2eTriggerSource,
  type Finding,
  type PricingTier,
  type RepoSnapshotEntry,
  type ProjectConfigV3,
  type RunCommandKind,
  type RunCommandStatus,
  type RunControlState,
  type VerifyCaptureConfig,
  type WorkerCommandResult,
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
export const orgMemberRoleEnum = pgEnum("org_member_role", ORG_MEMBER_ROLES);

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  githubId: text("github_id").notNull().unique(),
  githubLogin: text("github_login").notNull(),
  name: text("name").notNull(),
  email: text("email"),
  verifiedEmails: jsonb("verified_emails").$type<string[]>().notNull().default([]),
  avatarUrl: text("avatar_url"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  isPersonal: boolean("is_personal").notNull().default(false),
  encryptedDek: text("encrypted_dek").notNull(),
  dekVersion: integer("dek_version").notNull().default(1),
  efsAccessPointId: text("efs_access_point_id"),
  maxConcurrentTasks: integer("max_concurrent_tasks").notNull().default(4),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const orgMembers = pgTable(
  "org_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: orgMemberRoleEnum("role").notNull().default("member"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("org_members_org_user_key").on(t.orgId, t.userId),
    index("org_members_user_idx").on(t.userId),
  ],
);

export const orgInvitations = pgTable(
  "org_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email"),
    role: orgMemberRoleEnum("role").notNull().default("member"),
    tokenHash: text("token_hash").notNull().unique(),
    invitedByUserId: uuid("invited_by_user_id").references(() => users.id, { onDelete: "set null" }),
    expiresAt: ts("expires_at").notNull(),
    acceptedAt: ts("accepted_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("org_invitations_org_idx").on(t.orgId)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    activeOrgId: uuid("active_org_id").references(() => organizations.id, { onDelete: "set null" }),
    userAgent: text("user_agent"),
    ipAddress: text("ip_address"),
    expiresAt: ts("expires_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const githubInstallations = pgTable(
  "github_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    installationId: text("installation_id").notNull().unique(),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type").notNull(),
    accountAvatarUrl: text("account_avatar_url"),
    repositorySelection: text("repository_selection").notNull().default("selected"),
    suspendedAt: ts("suspended_at"),
    installedByUserId: uuid("installed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("github_installations_org_id_key").on(t.orgId, t.id),
    index("github_installations_org_idx").on(t.orgId),
  ],
);

export const orgSecrets = pgTable(
  "org_secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    hint: text("hint").notNull(),
    dekVersion: integer("dek_version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("org_secrets_org_name_key").on(t.orgId, t.name)],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    previewSlug: text("preview_slug").notNull().unique(),
    name: text("name").notNull(),
    owner: text("owner").notNull(),
    repo: text("repo").notNull(),
    githubInstallationId: uuid("github_installation_id"),
    defaultBranch: text("default_branch").notNull().default("main"),
    config: jsonb("config").$type<ProjectConfigV3>().notNull(),
    configHash: text("config_hash").notNull(),
    maxConcurrentTasks: integer("max_concurrent_tasks").notNull().default(3),
    archivedAt: ts("archived_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_org_id_key").on(t.orgId, t.id),
    uniqueIndex("projects_org_slug_key").on(t.orgId, t.slug),
    index("projects_org_idx").on(t.orgId),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("github_installation_id")`
    // instead of `.onDelete("no action")` so deleting an installation nulls only `github_installation_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "projects_org_installation_fk",
      columns: [t.orgId, t.githubInstallationId],
      foreignColumns: [githubInstallations.orgId, githubInstallations.id],
    }).onDelete("no action"),
  ],
);

export const projectSecrets = pgTable(
  "project_secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    hint: text("hint").notNull(),
    dekVersion: integer("dek_version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_secrets_project_name_key").on(t.projectId, t.name),
    index("project_secrets_org_project_idx").on(t.orgId, t.projectId),
    foreignKey({
      name: "project_secrets_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
  ],
);

// One owner per PR / branch within a Project: composite partial unique indexes
// (NULLs never conflict). Scoping by projectId lets two Projects track PR #12
// or identical branch names independently without colliding.
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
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
    // Repo set (key, owner, repo, defaultBranch) frozen at Task Start. Null until started.
    repoSnapshot: jsonb("repo_snapshot").$type<RepoSnapshotEntry[] | null>(),
    stageEnteredAt: ts("stage_entered_at").notNull().defaultNow(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_org_id_key").on(t.orgId, t.id),
    index("tasks_org_project_stage_idx").on(t.orgId, t.projectId, t.stageId),
    index("tasks_stage_kind_idx").on(t.stageKind),
    index("tasks_project_stage_idx").on(t.projectId, t.stageId),
    uniqueIndex("tasks_project_pull_request_number_key")
      .on(t.projectId, t.pullRequestNumber)
      .where(sql`${t.pullRequestNumber} is not null`),
    uniqueIndex("tasks_project_branch_name_key")
      .on(t.projectId, t.branchName)
      .where(sql`${t.branchName} is not null`),
    foreignKey({
      name: "tasks_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
  ],
);

// A Project's GitHub repositories. Exactly one non-removed row is primary. Removal is a soft delete
// so historical Task state keeps its reference. Legacy `projects.owner/repo/default_branch/
// github_installation_id` remain the source of truth until the legacy columns are dropped.
export const projectRepos = pgTable(
  "project_repos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    key: text("key").notNull(),
    owner: text("owner").notNull(),
    repo: text("repo").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    githubInstallationId: uuid("github_installation_id"),
    isPrimary: boolean("is_primary").notNull().default(false),
    // Merge order.
    position: integer("position").notNull().default(0),
    removedAt: ts("removed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_repos_org_id_key").on(t.orgId, t.id),
    uniqueIndex("project_repos_project_key_key")
      .on(t.projectId, t.key)
      .where(sql`${t.removedAt} is null`),
    uniqueIndex("project_repos_project_primary_key")
      .on(t.projectId)
      .where(sql`${t.isPrimary} and ${t.removedAt} is null`),
    index("project_repos_org_project_idx").on(t.orgId, t.projectId),
    foreignKey({
      name: "project_repos_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
    // 0006_project_repos.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("github_installation_id")`
    // (same as projects_org_installation_fk) so deleting an installation nulls only
    // `github_installation_id`, never the NOT NULL `org_id`. Preserve it in any generated migration.
    foreignKey({
      name: "project_repos_org_installation_fk",
      columns: [t.orgId, t.githubInstallationId],
      foreignColumns: [githubInstallations.orgId, githubInstallations.id],
    }).onDelete("no action"),
  ],
);

// Per-repo Task state. During the transition the legacy `tasks.branch_name/pull_request_*/
// merged_commit_sha` columns mean "primary repo only" and stay the source of truth for reads.
export const taskRepos = pgTable(
  "task_repos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    projectRepoId: uuid("project_repo_id").notNull(),
    branchName: text("branch_name"),
    baseSha: text("base_sha"),
    headSha: text("head_sha"),
    pullRequestNumber: integer("pull_request_number"),
    pullRequestUrl: text("pull_request_url"),
    mergedCommitSha: text("merged_commit_sha"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_repos_org_id_key").on(t.orgId, t.id),
    uniqueIndex("task_repos_task_repo_key").on(t.taskId, t.projectRepoId),
    uniqueIndex("task_repos_repo_pull_request_number_key")
      .on(t.projectRepoId, t.pullRequestNumber)
      .where(sql`${t.pullRequestNumber} is not null`),
    uniqueIndex("task_repos_repo_branch_name_key")
      .on(t.projectRepoId, t.branchName)
      .where(sql`${t.branchName} is not null`),
    index("task_repos_org_task_idx").on(t.orgId, t.taskId),
    foreignKey({
      name: "task_repos_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "task_repos_org_project_repo_fk",
      columns: [t.orgId, t.projectRepoId],
      foreignColumns: [projectRepos.orgId, projectRepos.id],
    }).onDelete("cascade"),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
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
    sandboxId: uuid("sandbox_id"),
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
  (t) => [
    uniqueIndex("agent_run_org_id_key").on(t.orgId, t.id),
    index("agent_runs_org_task_stage_idx").on(t.orgId, t.taskId, t.stageId, t.stageVisit),
    index("agent_runs_task_stage_idx").on(t.taskId, t.stageId, t.stageVisit),
    foreignKey({
      name: "agent_runs_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("sandbox_id")`
    // instead of `.onDelete("no action")` so deleting a sandbox nulls only `sandbox_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "agent_runs_org_sandbox_fk",
      columns: [t.orgId, t.sandboxId],
      foreignColumns: [taskSandboxes.orgId, taskSandboxes.id],
    }).onDelete("no action"),
  ],
);

export const agentRunCommands = pgTable(
  "agent_run_commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentRunId: uuid("agent_run_id").notNull(),
    taskId: uuid("task_id").notNull(),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<RunCommandKind>().notNull(),
    message: text("message"),
    delivery: text("delivery").$type<ChatDeliveryMode>(),
    skillName: text("skill_name"),
    skillKind: text("skill_kind").$type<AgentSkillKind>(),
    status: text("status").$type<RunCommandStatus>().notNull().default("PENDING"),
    createdAt: ts("created_at").notNull().defaultNow(),
    ackedAt: ts("acked_at"),
    appliedAt: ts("applied_at"),
  },
  (t) => [
    uniqueIndex("agent_run_commands_run_seq_key").on(t.agentRunId, t.seq),
    index("agent_run_commands_run_status_idx").on(t.agentRunId, t.status),
    index("agent_run_commands_org_task_idx").on(t.orgId, t.taskId),
    foreignKey({
      name: "agent_run_commands_org_run_fk",
      columns: [t.orgId, t.agentRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_run_commands_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
  ],
);

export const testRuns = pgTable(
  "test_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    componentId: text("component_id"),
    command: text("command").notNull().default(""),
    status: runStatusEnum("status").notNull().default("QUEUED"),
    attempt: integer("attempt").notNull().default(1),
    executionRef: text("execution_ref"),
    sandboxId: uuid("sandbox_id"),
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
  (t) => [
    uniqueIndex("test_run_org_id_key").on(t.orgId, t.id),
    index("test_runs_org_task_stage_idx").on(t.orgId, t.taskId, t.stageId, t.stageVisit),
    index("test_runs_task_stage_idx").on(t.taskId, t.stageId, t.stageVisit),
    foreignKey({
      name: "test_runs_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("sandbox_id")`
    // instead of `.onDelete("no action")` so deleting a sandbox nulls only `sandbox_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "test_runs_org_sandbox_fk",
      columns: [t.orgId, t.sandboxId],
      foreignColumns: [taskSandboxes.orgId, taskSandboxes.id],
    }).onDelete("no action"),
  ],
);

export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    agentRunId: uuid("agent_run_id").notNull(),
    text: text("text").notNull(),
    options: jsonb("options").$type<string[]>(),
    status: questionStatusEnum("status").notNull().default("PENDING"),
    answer: text("answer"),
    createdAt: ts("created_at").notNull().defaultNow(),
    answeredAt: ts("answered_at"),
  },
  (t) => [
    index("questions_org_task_idx").on(t.orgId, t.taskId),
    index("questions_task_id_idx").on(t.taskId),
    foreignKey({
      name: "questions_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "questions_org_run_fk",
      columns: [t.orgId, t.agentRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.id],
    }).onDelete("cascade"),
  ],
);

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    agentRunId: uuid("agent_run_id").notNull(),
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
  (t) => [
    index("reviews_org_task_idx").on(t.orgId, t.taskId),
    index("reviews_task_id_idx").on(t.taskId),
    foreignKey({
      name: "reviews_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "reviews_org_run_fk",
      columns: [t.orgId, t.agentRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.id],
    }).onDelete("cascade"),
  ],
);

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    stageId: text("stage_id").notNull(),
    stageVisit: integer("stage_visit").notNull().default(1),
    status: approvalStatusEnum("status").notNull().default("PENDING"),
    feedback: text("feedback"),
    createdAt: ts("created_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    index("approvals_org_task_idx").on(t.orgId, t.taskId),
    index("approvals_task_id_idx").on(t.taskId),
    foreignKey({
      name: "approvals_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
  ],
);

export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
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
  (t) => [
    index("deployments_org_task_idx").on(t.orgId, t.taskId),
    index("deployments_task_id_idx").on(t.taskId),
    foreignKey({
      name: "deployments_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
  ],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    stageId: text("stage_id").notNull(),
    agentRunId: uuid("agent_run_id"),
    testRunId: uuid("test_run_id"),
    type: artifactTypeEnum("type").notNull(),
    name: text("name").notNull(),
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull().default("application/octet-stream"),
    sizeBytes: integer("size_bytes"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("artifacts_org_task_idx").on(t.orgId, t.taskId),
    index("artifacts_task_id_idx").on(t.taskId),
    foreignKey({
      name: "artifacts_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("agent_run_id")`
    // instead of `.onDelete("no action")` so deleting an agent run nulls only `agent_run_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "artifacts_org_run_fk",
      columns: [t.orgId, t.agentRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.id],
    }).onDelete("no action"),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("test_run_id")`
    // instead of `.onDelete("no action")` so deleting a test run nulls only `test_run_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "artifacts_org_test_run_fk",
      columns: [t.orgId, t.testRunId],
      foreignColumns: [testRuns.orgId, testRuns.id],
    }).onDelete("no action"),
  ],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("events_org_task_created_idx").on(t.orgId, t.taskId, t.createdAt),
    index("events_task_created_idx").on(t.taskId, t.createdAt),
    foreignKey({
      name: "events_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
  ],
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
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    projectId: uuid("project_id").notNull(),
    status: sandboxStatusEnum("status").notNull().default("STARTING"),
    executionRef: text("execution_ref"),
    configHash: text("config_hash").notNull(),
    workspaceHeadSha: text("workspace_head_sha"),
    setupComponentIds: jsonb("setup_component_ids").$type<string[]>().notNull().default([]),
    availableSkills: jsonb("available_skills").$type<AgentSkillDto[]>().notNull().default([]),
    idleTimeoutSec: integer("idle_timeout_sec").notNull().default(1200),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    startedAt: ts("started_at").notNull().defaultNow(),
    stoppedAt: ts("stopped_at"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_sandbox_org_id_key").on(t.orgId, t.id),
    index("task_sandboxes_org_task_idx").on(t.orgId, t.taskId),
    index("task_sandboxes_task_idx").on(t.taskId),
    index("task_sandboxes_status_idx").on(t.status),
    uniqueIndex("task_sandboxes_active_task_key")
      .on(t.taskId)
      .where(sql`${t.status} in ('STARTING', 'ACTIVE', 'IDLE')`),
    foreignKey({
      name: "task_sandboxes_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "task_sandboxes_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const taskPreviews = pgTable(
  "task_previews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id"),
    projectId: uuid("project_id").notNull(),
    slug: text("slug").notNull().unique(),
    status: previewStatusEnum("status").notNull().default("STARTING"),
    isMain: boolean("is_main").notNull().default(false),
    promotedAt: ts("promoted_at"),
    branchName: text("branch_name").notNull(),
    commitSha: text("commit_sha"),
    executionRef: text("execution_ref"),
    sandboxId: uuid("sandbox_id"),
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
    index("task_previews_org_task_created_idx").on(t.orgId, t.taskId, t.createdAt),
    index("task_previews_org_project_created_idx").on(t.orgId, t.projectId, t.createdAt),
    index("task_previews_task_created_idx").on(t.taskId, t.createdAt),
    index("task_previews_status_expires_idx").on(t.status, t.expiresAt),
    uniqueIndex("task_previews_project_main_key")
      .on(t.projectId)
      .where(sql`${t.isMain} = true`),
    foreignKey({
      name: "task_previews_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "task_previews_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
    // 0000_init.sql uses PostgreSQL 16 column-list `ON DELETE SET NULL ("sandbox_id")`
    // instead of `.onDelete("no action")` so deleting a sandbox nulls only `sandbox_id`
    // (not NOT NULL `org_id`). Preserve that clause in any future generated migrations.
    foreignKey({
      name: "task_previews_org_sandbox_fk",
      columns: [t.orgId, t.sandboxId],
      foreignColumns: [taskSandboxes.orgId, taskSandboxes.id],
    }).onDelete("no action"),
  ],
);

export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    role: mcpTokenRoleEnum("role").notNull().default("write"),
    projectIds: jsonb("project_ids").$type<string[] | null>().default(null),
    // Member who issued the token. Null for tokens created before creator tracking existed.
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("mcp_tokens_org_created_idx").on(t.orgId, t.createdAt),
    index("mcp_tokens_created_at_idx").on(t.createdAt),
    index("mcp_tokens_org_creator_idx").on(t.orgId, t.createdByUserId),
  ],
);

export const e2eRuns = pgTable(
  "e2e_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    triggerSource: text("trigger_source").$type<E2eTriggerSource>().notNull().default("api"),
    ref: text("ref").notNull(),
    commitSha: text("commit_sha"),
    pullRequestNumber: integer("pull_request_number"),
    componentIds: jsonb("component_ids").$type<string[]>().notNull().default([]),
    capture: jsonb("capture").$type<VerifyCaptureConfig>().notNull(),
    grep: text("grep"),
    specPaths: jsonb("spec_paths").$type<string[]>().notNull().default([]),
    postPrComment: boolean("post_pr_comment").notNull().default(false),
    status: runStatusEnum("status").notNull().default("QUEUED"),
    executionRef: text("execution_ref"),
    configHash: text("config_hash").notNull(),
    configSnapshot: jsonb("config_snapshot").$type<ProjectConfigV3>().notNull(),
    exitCode: integer("exit_code"),
    passed: integer("passed"),
    failed: integer("failed"),
    skipped: integer("skipped"),
    durationMs: integer("duration_ms"),
    summaryMarkdown: text("summary_markdown"),
    commandResults: jsonb("command_results").$type<WorkerCommandResult[]>().notNull().default([]),
    error: text("error"),
    timeoutSec: integer("timeout_sec").notNull().default(1800),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("e2e_run_org_id_key").on(t.orgId, t.id),
    index("e2e_runs_org_project_created_idx").on(t.orgId, t.projectId, t.createdAt),
    index("e2e_runs_status_idx").on(t.status),
    foreignKey({
      name: "e2e_runs_org_project_fk",
      columns: [t.orgId, t.projectId],
      foreignColumns: [projects.orgId, projects.id],
    }).onDelete("cascade"),
  ],
);

export const e2eRunArtifacts = pgTable(
  "e2e_run_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    e2eRunId: uuid("e2e_run_id").notNull(),
    componentId: text("component_id"),
    type: artifactTypeEnum("type").notNull(),
    name: text("name").notNull(),
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull().default("application/octet-stream"),
    sizeBytes: integer("size_bytes"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("e2e_run_artifacts_org_run_idx").on(t.orgId, t.e2eRunId),
    index("e2e_run_artifacts_run_idx").on(t.e2eRunId),
    foreignKey({
      name: "e2e_run_artifacts_org_run_fk",
      columns: [t.orgId, t.e2eRunId],
      foreignColumns: [e2eRuns.orgId, e2eRuns.id],
    }).onDelete("cascade"),
  ],
);

export const mcpOAuthClients = pgTable("mcp_oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientName: text("client_name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const mcpOAuthCodes = pgTable(
  "mcp_oauth_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => mcpOAuthClients.clientId, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    role: mcpTokenRoleEnum("role").notNull().default("write"),
    projectIds: jsonb("project_ids").$type<string[] | null>().default(null),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    codeChallengeMethod: text("code_challenge_method").notNull().default("S256"),
    resource: text("resource"),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("mcp_oauth_codes_org_created_idx").on(t.orgId, t.createdAt)],
);

export const mcpOAuthGrants = pgTable(
  "mcp_oauth_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => mcpOAuthClients.clientId, { onDelete: "cascade" }),
    clientName: text("client_name").notNull(),
    role: mcpTokenRoleEnum("role").notNull().default("write"),
    projectIds: jsonb("project_ids").$type<string[] | null>().default(null),
    accessTokenHash: text("access_token_hash").notNull().unique(),
    accessTokenExpiresAt: ts("access_token_expires_at").notNull(),
    refreshTokenHash: text("refresh_token_hash").notNull().unique(),
    refreshTokenExpiresAt: ts("refresh_token_expires_at").notNull(),
    previousRefreshTokenHash: text("previous_refresh_token_hash"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("mcp_oauth_grants_org_created_idx").on(t.orgId, t.createdAt),
    index("mcp_oauth_grants_prev_refresh_idx").on(t.previousRefreshTokenHash),
    index("mcp_oauth_grants_org_user_idx").on(t.orgId, t.userId),
  ],
);

export const agentChatItems = pgTable(
  "agent_chat_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    agentRunId: uuid("agent_run_id").notNull(),
    seq: integer("seq").notNull().default(0),
    itemKey: text("item_key"),
    kind: text("kind").$type<AgentChatItemKind>().notNull(),
    role: text("role").$type<AgentChatRole>().notNull().default("assistant"),
    text: text("text").notNull().default(""),
    toolName: text("tool_name"),
    toolStatus: text("tool_status").$type<AgentChatToolStatus>(),
    toolInput: jsonb("tool_input").$type<Record<string, unknown> | null>().default(null),
    toolOutput: text("tool_output"),
    durationMs: integer("duration_ms"),
    delivery: text("delivery").$type<ChatDeliveryMode>(),
    skillName: text("skill_name"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agent_chat_items_run_item_key")
      .on(t.agentRunId, t.itemKey)
      .where(sql`${t.itemKey} is not null`),
    index("agent_chat_items_org_task_idx").on(t.orgId, t.taskId, t.createdAt),
    index("agent_chat_items_run_seq_idx").on(t.agentRunId, t.seq),
    foreignKey({
      name: "agent_chat_items_org_task_fk",
      columns: [t.orgId, t.taskId],
      foreignColumns: [tasks.orgId, tasks.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "agent_chat_items_org_run_fk",
      columns: [t.orgId, t.agentRunId],
      foreignColumns: [agentRuns.orgId, agentRuns.id],
    }).onDelete("cascade"),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type OrganizationRow = typeof organizations.$inferSelect;
export type OrgMemberRow = typeof orgMembers.$inferSelect;
export type OrgInvitationRow = typeof orgInvitations.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type GitHubInstallationRow = typeof githubInstallations.$inferSelect;
export type OrgSecretRow = typeof orgSecrets.$inferSelect;

export type ProjectRow = typeof projects.$inferSelect;
export type ProjectSecretRow = typeof projectSecrets.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type ProjectRepoRow = typeof projectRepos.$inferSelect;
export type TaskRepoRow = typeof taskRepos.$inferSelect;
export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentRunCommandRow = typeof agentRunCommands.$inferSelect;
export type AgentChatItemRow = typeof agentChatItems.$inferSelect;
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
export type McpOAuthClientRow = typeof mcpOAuthClients.$inferSelect;
export type McpOAuthCodeRow = typeof mcpOAuthCodes.$inferSelect;
export type McpOAuthGrantRow = typeof mcpOAuthGrants.$inferSelect;
export type E2eRunRow = typeof e2eRuns.$inferSelect;
export type E2eRunArtifactRow = typeof e2eRunArtifacts.$inferSelect;

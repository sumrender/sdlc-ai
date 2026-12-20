import { z } from "zod";
import {
  DEPLOY_PROVIDERS,
  DeployProviderSchema,
  MaxConcurrentTasksSchema,
  ProjectConfigV3Schema,
  SlugSchema,
  VerifyCaptureConfigSchema,
  type DeployProvider,
} from "./config";

export { DEPLOY_PROVIDERS, DeployProviderSchema, type DeployProvider };

export const GitRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (v) => !/[\s\0~^:?*[\]\\]/.test(v) && !v.includes("..") && !v.startsWith("-"),
    "Invalid git ref",
  );
export type GitRef = z.infer<typeof GitRefSchema>;

export const CommitShaSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{40}$/i, "commitSha must be a 40-char hex SHA");
export type CommitSha = z.infer<typeof CommitShaSchema>;

export const SYSTEM_STAGES = ["TODO", "DONE"] as const;
export const SystemStageSchema = z.enum(SYSTEM_STAGES);
export type SystemStage = z.infer<typeof SystemStageSchema>;

export const STAGE_KINDS = [
  "PLANNING",
  "DEVELOPMENT",
  "VERIFY_COMPONENT",
  "COMMAND_GATE",
  "GITHUB_CHECKS",
  "AGENT_REVIEW",
  "HUMAN_REVIEW",
  "DEPLOY",
] as const;
export const StageKindSchema = z.enum(STAGE_KINDS);
export type StageKind = z.infer<typeof StageKindSchema>;

export const TASK_STAGE_KINDS = [...SYSTEM_STAGES, ...STAGE_KINDS] as const;
export const TaskStageKindSchema = z.enum(TASK_STAGE_KINDS);
export type TaskStageKind = z.infer<typeof TaskStageKindSchema>;

export const RUN_KINDS = [
  "PLANNER",
  "DEVELOPER",
  "REVIEWER",
  "TEST_WRITER",
  "VERIFY",
  "COMMAND_GATE",
  "GITHUB_CHECKS",
  "PREVIEW",
  "STANDALONE_E2E",
] as const;
export const RunKindSchema = z.enum(RUN_KINDS);
export type RunKind = z.infer<typeof RunKindSchema>;

export const E2E_TRIGGER_SOURCES = ["api", "github_actions", "mcp", "ui"] as const;
export const E2eTriggerSourceSchema = z.enum(E2E_TRIGGER_SOURCES);
export type E2eTriggerSource = z.infer<typeof E2eTriggerSourceSchema>;

export const PREVIEW_STATUSES = ["STARTING", "RUNNING", "STOPPING", "STOPPED", "FAILED"] as const;
export const PreviewStatusSchema = z.enum(PREVIEW_STATUSES);
export type PreviewStatus = z.infer<typeof PreviewStatusSchema>;

export const TASK_STATUSES = ["READY", "RUNNING", "PAUSED", "WAITING", "FAILED", "COMPLETED"] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const RUN_STATUSES = ["QUEUED", "RUNNING", "PAUSED", "COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const SANDBOX_STATUSES = ["STARTING", "ACTIVE", "IDLE", "STOPPING", "STOPPED", "FAILED"] as const;
export const SandboxStatusSchema = z.enum(SANDBOX_STATUSES);
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;

export const PricingTierSchema = z.enum(["free", "go", "paid"]);
export type PricingTier = z.infer<typeof PricingTierSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().nullable().default(null),
  pricingTier: PricingTierSchema.nullable().default(null),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const RunControlStateSchema = z.enum(["RUNNING", "PAUSE_REQUESTED", "PAUSED", "CANCEL_REQUESTED"]);
export type RunControlState = z.infer<typeof RunControlStateSchema>;

export const RunCommandKindSchema = z.enum(["PAUSE", "RESUME", "STEER", "PAUSE_AND_STEER"]);
export type RunCommandKind = z.infer<typeof RunCommandKindSchema>;

export const RunCommandStatusSchema = z.enum(["PENDING", "ACKED", "APPLIED", "SUPERSEDED"]);
export type RunCommandStatus = z.infer<typeof RunCommandStatusSchema>;

export const ChatDeliveryModeSchema = z.enum(["steer", "queue", "interrupt"]);
export type ChatDeliveryMode = z.infer<typeof ChatDeliveryModeSchema>;

export const AgentSkillKindSchema = z.enum(["skill", "command"]);
export type AgentSkillKind = z.infer<typeof AgentSkillKindSchema>;

export const AgentSkillDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  kind: AgentSkillKindSchema.default("skill"),
  source: z.string().optional(),
});
export type AgentSkillDto = z.infer<typeof AgentSkillDtoSchema>;

export const AgentChatItemKindSchema = z.enum(["user", "assistant", "thinking", "tool", "system", "error"]);
export type AgentChatItemKind = z.infer<typeof AgentChatItemKindSchema>;

export const AgentChatRoleSchema = z.enum(["user", "assistant", "system"]);
export type AgentChatRole = z.infer<typeof AgentChatRoleSchema>;

export const AgentChatToolStatusSchema = z.enum(["running", "completed", "failed"]);
export type AgentChatToolStatus = z.infer<typeof AgentChatToolStatusSchema>;

export const QUESTION_STATUSES = ["PENDING", "ANSWERED"] as const;
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

export const VERDICTS = ["PASS", "REJECT"] as const;
export const VerdictSchema = z.enum(VERDICTS);
export type Verdict = z.infer<typeof VerdictSchema>;

export const HUMAN_REVIEW_DECISIONS = ["ACCEPTED", "REJECTED"] as const;
export const HumanReviewDecisionSchema = z.enum(HUMAN_REVIEW_DECISIONS);
export type HumanReviewDecision = z.infer<typeof HumanReviewDecisionSchema>;

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const;
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const DEPLOYMENT_STATUSES = ["PENDING", "BUILDING", "LIVE", "FAILED", "TIMED_OUT"] as const;
export const DeploymentStatusSchema = z.enum(DEPLOYMENT_STATUSES);
export type DeploymentStatus = z.infer<typeof DeploymentStatusSchema>;

export const ARTIFACT_TYPES = ["LOG", "PLAN", "REPORT", "TRACE", "VIDEO", "SCREENSHOT", "DIFF"] as const;
export const ArtifactTypeSchema = z.enum(ARTIFACT_TYPES);
export type ArtifactType = z.infer<typeof ArtifactTypeSchema>;

export const EVENT_TYPES = [
  "TASK_CREATED",
  "TASK_STAGE_CHANGED",
  "TASK_STATUS_CHANGED",
  "STAGE_ENTERED",
  "STAGE_COMPLETED",
  "STAGE_FAILED",
  "STAGE_REJECTED_TO_DEV",
  "AGENT_RUN_STARTED",
  "AGENT_RUN_COMPLETED",
  "AGENT_RUN_FAILED",
  "AGENT_PAUSE_REQUESTED",
  "AGENT_RUN_PAUSED",
  "AGENT_RUN_RESUMED",
  "AGENT_STEER_REQUESTED",
  "AGENT_RUN_STEERED",
  "QUESTION_CREATED",
  "QUESTION_ANSWERED",
  "CHECKS_STARTED",
  "CHECKS_COMPLETED",
  "PR_CREATED",
  "VERIFY_STARTED",
  "VERIFY_COMPLETED",
  "VERIFY_COVERAGE_DECIDED",
  "COMMAND_GATE_STARTED",
  "COMMAND_GATE_COMPLETED",
  "GITHUB_CHECKS_STARTED",
  "GITHUB_CHECKS_UPDATED",
  "GITHUB_CHECKS_COMPLETED",
  "REVIEW_COMPLETED",
  "REVIEW_ACCEPTED",
  "REVIEW_REJECTED",
  "REVIEW_EDITED",
  "REVIEW_SENT_BACK",
  "APPROVAL_REQUESTED",
  "APPROVAL_DECIDED",
  "MERGED",
  "DEPLOYMENT_UPDATED",
  "TASK_FAILED",
  "TASK_RETRIED",
  "TASK_DELETED",
  "PR_COMMENT_POSTED",
  "PREVIEW_STARTED",
  "PREVIEW_READY",
  "PREVIEW_STOPPED",
  "PREVIEW_FAILED",
  "PREVIEW_EXTENDED",
  "PREVIEW_PROMOTED",
  "PREVIEW_DEMOTED",
  "SANDBOX_STARTED",
  "SANDBOX_IDLE",
  "SANDBOX_STOPPED",
  "SANDBOX_FAILED",
] as const;
export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

export const FindingSchema = z.object({
  severity: SeveritySchema,
  message: z.string(),
  file: z.string().optional(),
  line: z.number().int().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const PlannerOutputSchema = z.object({
  plan: z.string().nullable().default(null),
  question: z
    .object({ text: z.string(), options: z.array(z.string()).nullable().default(null) })
    .nullable()
    .default(null),
});
export type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

export const ReviewOutputSchema = z.object({
  verdict: VerdictSchema,
  findings: z.array(FindingSchema).default([]),
});
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

const iso = z.string();

export const ORG_MEMBER_ROLES = ["owner", "admin", "member"] as const;
export const OrgMemberRoleSchema = z.enum(ORG_MEMBER_ROLES);
export type OrgMemberRole = z.infer<typeof OrgMemberRoleSchema>;

export const UserSummarySchema = z.object({
  id: z.string(),
  githubLogin: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const OrganizationSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  isPersonal: z.boolean(),
  role: OrgMemberRoleSchema,
  maxConcurrentTasks: MaxConcurrentTasksSchema,
  createdAt: iso,
});
export type OrganizationSummary = z.infer<typeof OrganizationSummarySchema>;

export const OrganizationDetailSchema = OrganizationSummarySchema.extend({
  dekVersion: z.number().int().nonnegative(),
  hasEfsAccessPoint: z.boolean(),
  updatedAt: iso,
});
export type OrganizationDetail = z.infer<typeof OrganizationDetailSchema>;

export const OrgMemberDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  userId: z.string(),
  role: OrgMemberRoleSchema,
  user: UserSummarySchema,
  createdAt: iso,
});
export type OrgMemberDto = z.infer<typeof OrgMemberDtoSchema>;

export const OrgInvitationDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  email: z.string().nullable(),
  role: OrgMemberRoleSchema,
  expiresAt: iso,
  acceptedAt: iso.nullable(),
  createdAt: iso,
  inviteUrl: z.string().optional(),
});
export type OrgInvitationDto = z.infer<typeof OrgInvitationDtoSchema>;

export const GitHubInstallationDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  installationId: z.string(),
  accountLogin: z.string(),
  accountType: z.string(),
  accountAvatarUrl: z.string().nullable(),
  repositorySelection: z.string(),
  suspendedAt: iso.nullable(),
  createdAt: iso,
});
export type GitHubInstallationDto = z.infer<typeof GitHubInstallationDtoSchema>;

export const GitHubRepoOptionSchema = z.object({
  id: z.number().int(),
  owner: z.string(),
  repo: z.string(),
  fullName: z.string(),
  defaultBranch: z.string(),
  private: z.boolean(),
});
export type GitHubRepoOption = z.infer<typeof GitHubRepoOptionSchema>;

export const GitHubWorkflowSummarySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string(),
  state: z.string(),
  htmlUrl: z.string().nullable().default(null),
  triggers: z.array(z.string()).default([]),
  runsOnPullRequest: z.boolean().default(false),
});
export type GitHubWorkflowSummary = z.infer<typeof GitHubWorkflowSummarySchema>;

/**
 * One repository of a Task's frozen repo set, captured at Task Start next to `configSnapshot`.
 * Everything downstream reads the snapshot, never the live `project_repos` set.
 */
export const RepoSnapshotEntrySchema = z.object({
  key: z.string().min(1),
  owner: z.string().min(1),
  repo: z.string().min(1),
  defaultBranch: z.string().min(1),
});
export type RepoSnapshotEntry = z.infer<typeof RepoSnapshotEntrySchema>;
export const RepoSnapshotSchema = z.array(RepoSnapshotEntrySchema);

/** Read-only view of a Project repository with its connection status (Settings). */
export const ProjectRepoSummarySchema = z.object({
  key: z.string(),
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  isPrimary: z.boolean(),
  position: z.number().int().nonnegative(),
  githubInstallationId: z.string().nullable().default(null),
  connection: z.enum(["installation", "installation_suspended", "token_fallback", "unconnected"]),
});
export type ProjectRepoSummary = z.infer<typeof ProjectRepoSummarySchema>;

const ProjectBaseSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  slug: z.string(),
  previewSlug: z.string(),
  name: z.string(),
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  githubInstallationId: z.string().nullable().default(null),
  maxConcurrentTasks: MaxConcurrentTasksSchema,
  configHash: z.string(),
});

export const ProjectSummarySchema = ProjectBaseSchema.extend({
  archivedAt: iso.nullable(),
  activeTaskCount: z.number().int(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export const ProjectSummaryListSchema = z.array(ProjectSummarySchema);

export const ProjectDetailSchema = ProjectBaseSchema.extend({
  config: ProjectConfigV3Schema,
  archivedAt: iso.nullable().default(null),
  createdAt: iso,
  updatedAt: iso,
});
export type ProjectDetail = z.infer<typeof ProjectDetailSchema>;

export const TaskSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  title: z.string(),
  description: z.string(),
  stageId: z.string(),
  stageKind: TaskStageKindSchema,
  stageVisit: z.number().int().positive(),
  status: TaskStatusSchema,
  rejectCounts: z.record(z.number().int().nonnegative()).default({}),
  plan: z.string().nullable(),
  issueNumber: z.number().int().nullable(),
  issueUrl: z.string().nullable(),
  branchName: z.string().nullable(),
  pullRequestNumber: z.number().int().nullable(),
  pullRequestUrl: z.string().nullable(),
  mergedCommitSha: z.string().nullable(),
  pendingFeedback: z.string().nullable(),
  error: z.string().nullable(),
  configHash: z.string().nullable(),
  stageEnteredAt: iso,
  createdAt: iso,
  updatedAt: iso,
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

export const AgentRunDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  agent: RunKindSchema,
  reviewerId: z.string().nullable(),
  componentId: z.string().nullable(),
  status: RunStatusSchema,
  controlState: RunControlStateSchema.default("RUNNING"),
  pausedAt: iso.nullable().default(null),
  totalPausedMs: z.number().int().nonnegative().default(0),
  attempt: z.number().int(),
  opencodeSessionId: z.string().nullable(),
  model: z.string(),
  executionRef: z.string().nullable(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().nullable().default(null),
  pricingTier: PricingTierSchema.nullable().default(null),
  startedAt: iso.nullable(),
  completedAt: iso.nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  createdAt: iso,
});
export type AgentRunDto = z.infer<typeof AgentRunDtoSchema>;

export const AgentRunCommandDtoSchema = z.object({
  id: z.string(),
  agentRunId: z.string(),
  taskId: z.string(),
  seq: z.number().int().nonnegative(),
  kind: RunCommandKindSchema,
  message: z.string().nullable().default(null),
  delivery: ChatDeliveryModeSchema.nullable().default(null),
  skillName: z.string().nullable().default(null),
  skillKind: AgentSkillKindSchema.nullable().default(null),
  status: RunCommandStatusSchema,
  createdAt: iso,
  ackedAt: iso.nullable().default(null),
  appliedAt: iso.nullable().default(null),
});
export type AgentRunCommandDto = z.infer<typeof AgentRunCommandDtoSchema>;

export const AgentChatItemDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  agentRunId: z.string(),
  seq: z.number().int().nonnegative(),
  itemKey: z.string().nullable().default(null),
  kind: AgentChatItemKindSchema,
  role: AgentChatRoleSchema.default("assistant"),
  text: z.string().default(""),
  toolName: z.string().nullable().default(null),
  toolStatus: AgentChatToolStatusSchema.nullable().default(null),
  toolInput: z.record(z.unknown()).nullable().default(null),
  toolOutput: z.string().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  delivery: ChatDeliveryModeSchema.nullable().default(null),
  skillName: z.string().nullable().default(null),
  createdAt: iso,
  updatedAt: iso,
});
export type AgentChatItemDto = z.infer<typeof AgentChatItemDtoSchema>;

export const TestRunDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  componentId: z.string().nullable(),
  command: z.string(),
  status: RunStatusSchema,
  attempt: z.number().int(),
  executionRef: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  passed: z.number().int().nullable(),
  failed: z.number().int().nullable(),
  skipped: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  summaryMarkdown: z.string().nullable().default(null),
  error: z.string().nullable(),
  coverageChecked: z.boolean().default(false),
  generatedSpecPath: z.string().nullable().default(null),
  startedAt: iso.nullable(),
  completedAt: iso.nullable(),
  createdAt: iso,
});
export type TestRunDto = z.infer<typeof TestRunDtoSchema>;

export const QuestionDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  agentRunId: z.string(),
  text: z.string(),
  options: z.array(z.string()).nullable(),
  status: QuestionStatusSchema,
  answer: z.string().nullable(),
  createdAt: iso,
  answeredAt: iso.nullable(),
});
export type QuestionDto = z.infer<typeof QuestionDtoSchema>;

export const ReviewDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  agentRunId: z.string(),
  reviewerId: z.string(),
  verdict: VerdictSchema,
  findings: z.array(FindingSchema),
  humanDecision: HumanReviewDecisionSchema.nullable().default(null),
  humanComment: z.string().nullable().default(null),
  humanDecidedAt: iso.nullable().default(null),
  humanEdited: z.boolean().default(false),
  originalVerdict: VerdictSchema.nullable().default(null),
  originalFindings: z.array(FindingSchema).nullable().default(null),
  createdAt: iso,
});
export type ReviewDto = z.infer<typeof ReviewDtoSchema>;

export const ApprovalDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  status: ApprovalStatusSchema,
  feedback: z.string().nullable(),
  createdAt: iso,
  decidedAt: iso.nullable(),
});
export type ApprovalDto = z.infer<typeof ApprovalDtoSchema>;

export const DeploymentDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  targetId: z.string(),
  componentId: z.string(),
  provider: DeployProviderSchema,
  commitSha: z.string(),
  providerRef: z.string().nullable(),
  status: DeploymentStatusSchema,
  url: z.string().nullable(),
  error: z.string().nullable(),
  lastPolledAt: iso.nullable(),
  createdAt: iso,
});
export type DeploymentDto = z.infer<typeof DeploymentDtoSchema>;

export const ArtifactDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  stageId: z.string(),
  agentRunId: z.string().nullable(),
  testRunId: z.string().nullable(),
  type: ArtifactTypeSchema,
  name: z.string(),
  storageKey: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nullable(),
  createdAt: iso,
});
export type ArtifactDto = z.infer<typeof ArtifactDtoSchema>;

export const EventDtoSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  type: EventTypeSchema,
  payload: z.record(z.unknown()),
  createdAt: iso,
});
export type EventDto = z.infer<typeof EventDtoSchema>;

export const TaskPreviewDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  taskId: z.string().nullable(),
  projectId: z.string(),
  slug: z.string(),
  status: PreviewStatusSchema,
  branchName: z.string(),
  commitSha: z.string().nullable(),
  url: z.string(),
  isMain: z.boolean().default(false),
  promotedAt: iso.nullable().default(null),
  mainUrl: z.string().nullable().default(null),
  targetPort: z.number().int(),
  exposePath: z.string(),
  rewriteHost: z.boolean(),
  ttlMinutes: z.number().int(),
  expiresAt: iso,
  startedAt: iso.nullable(),
  readyAt: iso.nullable(),
  stoppedAt: iso.nullable(),
  error: z.string().nullable(),
  createdAt: iso,
});
export type TaskPreviewDto = z.infer<typeof TaskPreviewDtoSchema>;

export const ProjectMainPreviewSchema = z.object({
  projectId: z.string(),
  projectSlug: z.string(),
  mainUrl: z.string().nullable(),
  preview: TaskPreviewDtoSchema.nullable(),
  taskTitle: z.string().nullable(),
});
export type ProjectMainPreview = z.infer<typeof ProjectMainPreviewSchema>;

export const PreviewLogLineSchema = z.object({
  service: z.string(),
  stream: z.enum(["stdout", "stderr"]),
  line: z.string(),
  at: iso,
});
export type PreviewLogLine = z.infer<typeof PreviewLogLineSchema>;

export const TaskDetailSchema = TaskSummarySchema.extend({
  configSnapshot: ProjectConfigV3Schema.nullable(),
  agentRuns: z.array(AgentRunDtoSchema),
  runCommands: z.array(AgentRunCommandDtoSchema).default([]),
  chatItems: z.array(AgentChatItemDtoSchema).default([]),
  availableSkills: z.array(AgentSkillDtoSchema).default([]),
  testRuns: z.array(TestRunDtoSchema),
  questions: z.array(QuestionDtoSchema),
  reviews: z.array(ReviewDtoSchema),
  approvals: z.array(ApprovalDtoSchema),
  deployments: z.array(DeploymentDtoSchema),
  preview: TaskPreviewDtoSchema.nullable().default(null),
  artifacts: z.array(ArtifactDtoSchema),
  events: z.array(EventDtoSchema),
});
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

export const WorkerCommandResultSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  componentId: SlugSchema.nullable().default(null),
  exitCode: z.number().int(),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  optional: z.boolean().default(false),
  passed: z.boolean(),
  error: z.string().nullable().default(null),
});
export type WorkerCommandResult = z.infer<typeof WorkerCommandResultSchema>;

export const E2eRunArtifactDtoSchema = z.object({
  id: z.string(),
  e2eRunId: z.string(),
  componentId: z.string().nullable(),
  type: ArtifactTypeSchema,
  name: z.string(),
  storageKey: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nullable(),
  createdAt: iso,
});
export type E2eRunArtifactDto = z.infer<typeof E2eRunArtifactDtoSchema>;

export const E2eRunSummaryDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  projectId: z.string(),
  projectSlug: z.string().optional(),
  triggerSource: E2eTriggerSourceSchema,
  ref: z.string(),
  commitSha: z.string().nullable(),
  pullRequestNumber: z.number().int().nullable(),
  componentIds: z.array(z.string()),
  capture: VerifyCaptureConfigSchema,
  grep: z.string().nullable(),
  specPaths: z.array(z.string()),
  postPrComment: z.boolean(),
  status: RunStatusSchema,
  executionRef: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  passed: z.number().int().nullable(),
  failed: z.number().int().nullable(),
  skipped: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  summaryMarkdown: z.string().nullable(),
  error: z.string().nullable(),
  timeoutSec: z.number().int(),
  reportUrl: z.string().nullable(),
  uiUrl: z.string().nullable(),
  startedAt: iso.nullable(),
  completedAt: iso.nullable(),
  createdAt: iso,
  updatedAt: iso,
});
export type E2eRunSummaryDto = z.infer<typeof E2eRunSummaryDtoSchema>;

export const E2eRunDetailDtoSchema = E2eRunSummaryDtoSchema.extend({
  commandResults: z.array(WorkerCommandResultSchema).default([]),
  artifacts: z.array(E2eRunArtifactDtoSchema).default([]),
});
export type E2eRunDetailDto = z.infer<typeof E2eRunDetailDtoSchema>;

export const E2eLogLineSchema = z.object({
  seq: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr", "system"]),
  source: z.string().optional(),
  line: z.string(),
  at: iso,
});
export type E2eLogLine = z.infer<typeof E2eLogLineSchema>;

export const SseMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), orgId: z.string(), projectId: z.string(), event: EventDtoSchema }),
  z.object({
    kind: z.literal("agent_output"),
    orgId: z.string(),
    projectId: z.string(),
    taskId: z.string(),
    agentRunId: z.string().nullable(),
    testRunId: z.string().nullable(),
    line: z.string(),
    at: iso,
  }),
  z.object({
    kind: z.literal("agent_usage"),
    orgId: z.string(),
    projectId: z.string(),
    taskId: z.string(),
    agentRunId: z.string(),
    usage: TokenUsageSchema,
    at: iso,
  }),
  z.object({
    kind: z.literal("agent_chat"),
    orgId: z.string(),
    projectId: z.string(),
    taskId: z.string(),
    item: AgentChatItemDtoSchema,
    truncated: z.boolean().optional(),
  }),
]);
export type SseMessage = z.infer<typeof SseMessageSchema>;

/**
 * The shape the Kanban renders one card from: TaskSummary plus the live
 * execution facts needed by board cards without fetching full TaskDetail.
 */
export const BoardTaskSchema = TaskSummarySchema.extend({
  activeRunKind: RunKindSchema.nullable(),
  activeReviewerId: z.string().nullable(),
  activeComponentId: z.string().nullable(),
  pendingQuestion: QuestionDtoSchema.nullable(),
  pendingApprovalId: z.string().nullable(),
});
export type BoardTask = z.infer<typeof BoardTaskSchema>;

export const BoardTaskListSchema = z.array(BoardTaskSchema);

// ---- SSE Event Payloads -----------------------------------------------------

export const TaskStageChangedPayloadSchema = z.object({
  fromStageId: z.string(),
  fromStageKind: TaskStageKindSchema,
  toStageId: z.string(),
  toStageKind: TaskStageKindSchema,
  stageVisit: z.number().int().positive(),
  status: TaskStatusSchema,
});
export type TaskStageChangedPayload = z.infer<typeof TaskStageChangedPayloadSchema>;

export const TaskStatusChangedPayloadSchema = z.object({
  status: TaskStatusSchema,
});
export type TaskStatusChangedPayload = z.infer<typeof TaskStatusChangedPayloadSchema>;

export const AgentRunStartedPayloadSchema = z.object({
  agentRunId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
  agent: RunKindSchema,
  reviewerId: z.string().nullable().optional(),
  componentId: z.string().nullable().optional(),
  attempt: z.number().int().optional(),
  model: z.string().optional(),
});
export type AgentRunStartedPayload = z.infer<typeof AgentRunStartedPayloadSchema>;

export const QuestionCreatedPayloadSchema = z.object({
  question: QuestionDtoSchema,
});
export type QuestionCreatedPayload = z.infer<typeof QuestionCreatedPayloadSchema>;

export const ApprovalRequestedPayloadSchema = z.object({
  approvalId: z.string(),
  stageId: z.string(),
  stageVisit: z.number().int().positive(),
});
export type ApprovalRequestedPayload = z.infer<typeof ApprovalRequestedPayloadSchema>;

export const TaskCreatedPayloadSchema = z.object({
  task: BoardTaskSchema,
});
export type TaskCreatedPayload = z.infer<typeof TaskCreatedPayloadSchema>;

export const ApprovalDecidedPayloadSchema = z.object({
  approvalId: z.string(),
  decision: z.enum(["APPROVED", "REJECTED"]),
  feedback: z.string().nullable().optional(),
});
export type ApprovalDecidedPayload = z.infer<typeof ApprovalDecidedPayloadSchema>;

export const VerifyCoverageDecidedPayloadSchema = z.object({
  componentId: z.string(),
  covered: z.boolean(),
  generatedSpecPath: z.string().nullable().optional(),
  rationale: z.string().nullable().optional(),
});
export type VerifyCoverageDecidedPayload = z.infer<typeof VerifyCoverageDecidedPayloadSchema>;

export const PRCommentPostedPayloadSchema = z.object({
  url: z.string(),
  videoUrl: z.string().nullable().optional(),
  testRunId: z.string().nullable().optional(),
});
export type PRCommentPostedPayload = z.infer<typeof PRCommentPostedPayloadSchema>;

export const TaskDeletedPayloadSchema = z.object({
  title: z.string().optional(),
});
export type TaskDeletedPayload = z.infer<typeof TaskDeletedPayloadSchema>;

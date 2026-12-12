import { z } from "zod";
import {
  DEFAULT_MAX_CONCURRENT_TASKS,
  MAX_CONCURRENT_TASKS_LIMIT,
  MAX_PREVIEW_TTL_MINUTES,
  MIN_PREVIEW_TTL_MINUTES,
  MaxConcurrentTasksSchema,
  OrgSlugSchema,
  ProjectConfigV3Schema,
  ProjectSlugSchema,
  RepositorySchema,
  SecretMetaSchema,
  SecretsWriteMapSchema,
  SlugSchema,
  VerifyCaptureModeSchema,
  validateRelativeRepoPath,
} from "./config";
import {
  AgentSkillKindSchema,
  ChatDeliveryModeSchema,
  E2eLogLineSchema,
  FindingSchema,
  GitHubInstallationDtoSchema,
  GitHubRepoOptionSchema,
  GitHubWorkflowSummarySchema,
  HumanReviewDecisionSchema,
  OrgMemberRoleSchema,
  OrganizationSummarySchema,
  ProjectDetailSchema,
  ProjectMainPreviewSchema,
  ProjectRepoSummarySchema,
  TaskStageKindSchema,
  UserSummarySchema,
  VerdictSchema,
} from "./domain";

export const AuthModeSchema = z.enum(["required", "dev"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const AuthMeResponseSchema = z.object({
  user: UserSummarySchema,
  activeOrg: OrganizationSummarySchema,
  orgs: z.array(OrganizationSummarySchema),
  authMode: AuthModeSchema,
  githubOAuthEnabled: z.boolean(),
  githubAppEnabled: z.boolean(),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const CreateOrganizationSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: OrgSlugSchema.optional(),
});
export type CreateOrganizationInput = z.output<typeof CreateOrganizationSchema>;
export type CreateOrganizationInputRaw = z.input<typeof CreateOrganizationSchema>;

export const UpdateOrganizationSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    maxConcurrentTasks: MaxConcurrentTasksSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.maxConcurrentTasks !== undefined, {
    message: "name or maxConcurrentTasks is required",
  });
export type UpdateOrganizationInput = z.infer<typeof UpdateOrganizationSchema>;

export const SwitchOrgSchema = z.object({
  orgId: z.string().uuid(),
});
export type SwitchOrgInput = z.infer<typeof SwitchOrgSchema>;

export const DevLoginSchema = z.object({
  githubLogin: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120).optional(),
  orgSlug: OrgSlugSchema.optional(),
  orgName: z.string().trim().min(1).max(100).optional(),
});
export type DevLoginInput = z.infer<typeof DevLoginSchema>;

export const CreateOrgInvitationSchema = z.object({
  email: z.string().trim().email().nullable().optional(),
  role: OrgMemberRoleSchema.default("member"),
  expiresInDays: z.number().int().min(1).max(30).default(7),
});
export type CreateOrgInvitationInput = z.output<typeof CreateOrgInvitationSchema>;
export type CreateOrgInvitationInputRaw = z.input<typeof CreateOrgInvitationSchema>;

export const UpdateOrgMemberRoleSchema = z.object({
  role: OrgMemberRoleSchema,
});
export type UpdateOrgMemberRoleInput = z.infer<typeof UpdateOrgMemberRoleSchema>;

export const AcceptInvitationResponseSchema = z.object({
  org: OrganizationSummarySchema,
});
export type AcceptInvitationResponse = z.infer<typeof AcceptInvitationResponseSchema>;

export const OrgSecretsListResponseSchema = z.object({
  secrets: z.array(SecretMetaSchema),
  dekVersion: z.number().int().nonnegative(),
});
export type OrgSecretsListResponse = z.infer<typeof OrgSecretsListResponseSchema>;

export const InstallUrlResponseSchema = z.object({
  url: z.string().url(),
});
export type InstallUrlResponse = z.infer<typeof InstallUrlResponseSchema>;

export const GitHubInstallationReposResponseSchema = z.object({
  repos: z.array(GitHubRepoOptionSchema),
});
export type GitHubInstallationReposResponse = z.infer<typeof GitHubInstallationReposResponseSchema>;

export const CreateProjectSchema = z.object({
  slug: ProjectSlugSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  repository: RepositorySchema,
  githubInstallationId: z.string().uuid().nullable().optional(),
  config: ProjectConfigV3Schema,
  maxConcurrentTasks: MaxConcurrentTasksSchema.default(DEFAULT_MAX_CONCURRENT_TASKS),
  secrets: SecretsWriteMapSchema.optional(),
});
export type CreateProjectInput = z.output<typeof CreateProjectSchema>;
export type CreateProjectInputRaw = z.input<typeof CreateProjectSchema>;

export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  repository: RepositorySchema.optional(),
  githubInstallationId: z.string().uuid().nullable().optional(),
  config: ProjectConfigV3Schema.optional(),
  maxConcurrentTasks: MaxConcurrentTasksSchema.optional(),
  secrets: SecretsWriteMapSchema.optional(),
});
export type UpdateProjectInput = z.output<typeof UpdateProjectSchema>;
export type UpdateProjectInputRaw = z.input<typeof UpdateProjectSchema>;

// TODO: Re-introduce repo auto-inspection schemas later once manual ProjectConfigV3 onboarding is solid.

export const CreateTaskSchema = z
  .object({
    projectId: z.string().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(10_000).default(""),
    issueRef: z.string().trim().min(1).max(300).optional(),
    pullRef: z.string().trim().min(1).max(300).optional(),
    force: z.boolean().optional(),
  })
  .refine((v) => v.title || v.issueRef || v.pullRef, {
    message: "title or issueRef/pullRef is required",
  });
export type CreateTaskInput = z.infer<typeof CreateTaskSchema>;

export const AnswerQuestionSchema = z.object({
  answer: z.string().trim().min(1).max(4_000),
});
export type AnswerQuestionInput = z.infer<typeof AnswerQuestionSchema>;

export const HumanReviewSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("APPROVED") }),
  z.object({ decision: z.literal("REJECTED"), feedback: z.string().trim().min(1).max(10_000) }),
]);
export type HumanReviewInput = z.infer<typeof HumanReviewSchema>;

/**
 * Human moderation of a single agent Review. ACCEPTED means "valid, keep it"
 * (optional insights comment); REJECTED means "invalid, ignore it" (comment
 * required so anyone opening the Task sees why). Does not move the Task.
 */
export const DecideReviewSchema = z
  .object({
    decision: HumanReviewDecisionSchema,
    comment: z.string().trim().max(4_000).default(""),
  })
  .refine((v) => v.decision !== "REJECTED" || v.comment.length > 0, {
    message: "A comment is required when marking a review invalid.",
    path: ["comment"],
  });
export type DecideReviewInput = z.infer<typeof DecideReviewSchema>;

/** Curate a Review before sending it back: overwrite verdict and/or findings. */
export const UpdateReviewSchema = z
  .object({
    verdict: VerdictSchema.optional(),
    findings: z.array(FindingSchema).max(100).optional(),
  })
  .refine((v) => v.verdict !== undefined || v.findings !== undefined, {
    message: "verdict or findings is required",
  });
export type UpdateReviewInput = z.infer<typeof UpdateReviewSchema>;

/**
 * Send one (possibly edited) Review back to the Developer. Applies the given
 * verdict/findings first when present, then rejects the pending Approval with
 * only this Review's findings plus the comment and moves back to DEVELOPMENT.
 */
export const SendReviewBackSchema = z.object({
  comment: z.string().trim().max(10_000).default(""),
  verdict: VerdictSchema.optional(),
  findings: z.array(FindingSchema).max(100).optional(),
});
export type SendReviewBackInput = z.infer<typeof SendReviewBackSchema>;

/**
 * Body of DELETE /tasks/:id. Deleting a Task also stops it when runs are live;
 * these flags additionally close the Task's GitHub issue and/or pull request.
 */
export const DeleteTaskSchema = z.object({
  closeIssue: z.boolean().optional(),
  closePullRequest: z.boolean().optional(),
});
export type DeleteTaskInput = z.infer<typeof DeleteTaskSchema>;

/** Response of DELETE /tasks/:id: the removed Task plus how much GitHub cleanup happened. */
export const DeleteTaskResultSchema = z.object({
  id: z.string(),
  title: z.string(),
  issuesClosed: z.number().int(),
  pullRequestsClosed: z.number().int(),
});
export type DeleteTaskResult = z.infer<typeof DeleteTaskResultSchema>;

export const PauseTaskSchema = z.object({
  agentRunId: z.string().min(1).optional(),
});
export type PauseTaskInput = z.infer<typeof PauseTaskSchema>;

export const ResumeTaskSchema = z.object({
  agentRunId: z.string().min(1).optional(),
});
export type ResumeTaskInput = z.infer<typeof ResumeTaskSchema>;

export const SteerTaskSchema = z.object({
  message: z.string().trim().min(1).max(4_000),
  agentRunId: z.string().min(1).optional(),
  pauseFirst: z.boolean().optional(),
  delivery: ChatDeliveryModeSchema.optional(),
  skill: z.string().trim().min(1).max(120).optional(),
  skillKind: AgentSkillKindSchema.optional(),
});
export type SteerTaskInput = z.infer<typeof SteerTaskSchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const ModelTierSchema = z.enum(["go", "free", "paid"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const ModelCostRatesSchema = z.object({
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cache: z
    .object({
      read: z.number().nonnegative().optional(),
      write: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type ModelCostRates = z.infer<typeof ModelCostRatesSchema>;

export const ModelCostSchema = ModelCostRatesSchema.extend({
  overrides: z.record(ModelCostRatesSchema).optional(),
});
export type ModelCost = z.infer<typeof ModelCostSchema>;

export const AvailableModelSchema = z.object({
  id: z.string(),
  rawId: z.string(),
  provider: z.string(),
  label: z.string(),
  free: z.boolean(),
  tier: ModelTierSchema.optional(),
  cost: ModelCostSchema.optional(),
});
export type AvailableModel = z.infer<typeof AvailableModelSchema>;

export const AvailableModelsResponseSchema = z.object({
  models: z.array(AvailableModelSchema),
  defaultModels: z.object({
    developer: z.string(),
    fast: z.string(),
  }),
  source: z.enum(["opencode", "fakes", "fallback"]),
  warning: z.string().nullable(),
});
export type AvailableModelsResponse = z.infer<typeof AvailableModelsResponseSchema>;

export const ModelIdSchema = z
  .string()
  .trim()
  .min(1, "Model ID must not be empty")
  .refine(
    (value) => !/[\s\x00-\x1f\x7f]/.test(value),
    "Model ID must not contain whitespace or control characters",
  );

export const ProjectModelsUpdateSchema = z.object({
  developer: ModelIdSchema,
  fast: ModelIdSchema,
});
export type ProjectModelsUpdate = z.infer<typeof ProjectModelsUpdateSchema>;

export const UpdateProjectSettingsSchema = z
  .object({
    maxConcurrentTasks: MaxConcurrentTasksSchema.optional(),
    models: ProjectModelsUpdateSchema.optional(),
  })
  .refine((v) => v.maxConcurrentTasks !== undefined || v.models !== undefined, {
    message: "maxConcurrentTasks or models is required",
  });
export type UpdateProjectSettingsInput = z.infer<typeof UpdateProjectSettingsSchema>;

export const MAX_CONCURRENT_TASKS_ERROR_CODE = "MAX_CONCURRENT_TASKS" as const;
export const MAX_CONCURRENT_PREVIEWS_ERROR_CODE = "MAX_CONCURRENT_PREVIEWS" as const;
export const MAX_CONCURRENT_E2E_RUNS_ERROR_CODE = "MAX_CONCURRENT_E2E_RUNS" as const;
export const DUPLICATE_TASK_ERROR_CODE = "DUPLICATE_TASK" as const;

export const StartE2eRunSchema = z.object({
  ref: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine(
      (v) => !/[\s\0~^:?*[\]\\]/.test(v) && !v.includes("..") && !v.startsWith("-"),
      "Invalid git ref",
    )
    .optional(),
  commitSha: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{40}$/i, "commitSha must be a 40-char hex SHA")
    .optional(),
  pullRequestNumber: z.number().int().positive().optional(),
  componentId: SlugSchema.optional(),
  componentIds: z.array(SlugSchema).min(1).max(20).optional(),
  grep: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !/[\r\n\0]/.test(v), "grep must not contain newlines or NUL characters")
    .optional(),
  specPaths: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(300)
        .refine(
          (v) =>
            validateRelativeRepoPath(v, false) === null &&
            !v.startsWith("-") &&
            !/[\r\n\0$`\\;&|<>]/.test(v),
          "specPath must be a safe repo-relative path",
        ),
    )
    .max(20)
    .optional(),
  capture: z
    .object({
      video: VerifyCaptureModeSchema.optional(),
      trace: VerifyCaptureModeSchema.optional(),
      htmlReport: z.boolean().optional(),
    })
    .optional(),
  postPrComment: z.boolean().default(false),
  timeoutSec: z.number().int().min(60).max(7200).default(1800),
});
export type StartE2eRunInput = z.output<typeof StartE2eRunSchema>;
export type StartE2eRunInputRaw = z.input<typeof StartE2eRunSchema>;

export const E2eLogsResponseSchema = z.object({
  status: z.string(),
  lines: z.array(E2eLogLineSchema),
});
export type E2eLogsResponse = z.infer<typeof E2eLogsResponseSchema>;

export const StartPreviewSchema = z
  .object({
    ttlMinutes: z.number().int().min(MIN_PREVIEW_TTL_MINUTES).max(MAX_PREVIEW_TTL_MINUTES).optional(),
  })
  .default({});
export type StartPreviewInput = z.infer<typeof StartPreviewSchema>;

export const StartProjectPreviewSchema = z
  .object({
    branchName: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine(
        (v) => !/[\s\0~^:?*[\]\\]/.test(v) && !v.includes("..") && !v.startsWith("-"),
        "Invalid git branch name",
      )
      .optional(),
    commitSha: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{40}$/i, "commitSha must be a 40-char hex SHA")
      .optional(),
    ttlMinutes: z.number().int().min(MIN_PREVIEW_TTL_MINUTES).max(MAX_PREVIEW_TTL_MINUTES).optional(),
    promoteToMain: z.boolean().optional(),
  })
  .default({});
export type StartProjectPreviewInput = z.output<typeof StartProjectPreviewSchema>;
export type StartProjectPreviewInputRaw = z.input<typeof StartProjectPreviewSchema>;

export const StopProjectPreviewSchema = z
  .object({
    branchName: z.string().trim().min(1).max(255).optional(),
  })
  .default({});
export type StopProjectPreviewInput = z.infer<typeof StopProjectPreviewSchema>;

export const ExtendPreviewSchema = z
  .object({
    minutes: z.number().int().min(5).max(120).default(30),
  })
  .default({});
export type ExtendPreviewInput = z.infer<typeof ExtendPreviewSchema>;

export const CreatePreviewSessionSchema = z
  .object({
    target: z.enum(["task", "main"]).default("task"),
  })
  .default({});
export type CreatePreviewSessionInput = z.infer<typeof CreatePreviewSessionSchema>;

export const PreviewSessionResponseSchema = z.object({
  url: z.string().url(),
  expiresAt: z.string(),
});
export type PreviewSessionResponse = z.infer<typeof PreviewSessionResponseSchema>;

/** Accepts "123", "#123", or a full GitHub issue/PR URL; returns the number or null. */
export function parseGitHubRef(ref: string): number | null {
  const trimmed = ref.trim();
  const numMatch = trimmed.match(/^#?(\d+)$/);
  if (numMatch) return Number(numMatch[1]);

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;

  const pathMatch = url.pathname.match(/^\/[^/]+\/[^/]+\/(?:issues|pull)\/(\d+)(?:\/.*)?$/i);
  if (pathMatch) return Number(pathMatch[1]);
  return null;
}

export const TestConnectionSchema = z.object({
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  token: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  githubInstallationId: z.string().uuid().optional(),
});
export type TestConnectionInput = z.infer<typeof TestConnectionSchema>;

export const UpsertSecretSchema = z.object({
  value: z.string().min(1),
});
export type UpsertSecretInput = z.infer<typeof UpsertSecretSchema>;

export const DeleteProjectResultSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  tasksDeleted: z.number().int(),
});
export type DeleteProjectResult = z.infer<typeof DeleteProjectResultSchema>;

/** REST and SSE paths, relative to the API origin. Shared so client and server never drift. */
export const API_PATHS = {
  health: "/health",
  authMe: "/auth/me",
  authGithub: "/auth/github",
  authLogout: "/auth/logout",
  authSwitchOrg: "/auth/switch-org",
  authDevLogin: "/auth/dev-login",
  orgs: "/orgs",
  org: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}`,
  orgMembers: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}/members`,
  orgMember: (orgId: string, userId: string) =>
    `/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
  orgInvitations: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}/invitations`,
  orgInvitation: (orgId: string, invitationId: string) =>
    `/orgs/${encodeURIComponent(orgId)}/invitations/${encodeURIComponent(invitationId)}`,
  acceptInvitation: (token: string) => `/invitations/${encodeURIComponent(token)}/accept`,
  orgSecrets: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}/secrets`,
  orgSecret: (orgId: string, name: string) =>
    `/orgs/${encodeURIComponent(orgId)}/secrets/${encodeURIComponent(name)}`,
  orgGitHubAppInstallUrl: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}/github-app/install-url`,
  orgGitHubInstallations: (orgId: string) => `/orgs/${encodeURIComponent(orgId)}/github-installations`,
  orgGitHubInstallation: (orgId: string, id: string) =>
    `/orgs/${encodeURIComponent(orgId)}/github-installations/${encodeURIComponent(id)}`,
  orgGitHubInstallationRepos: (orgId: string, id: string) =>
    `/orgs/${encodeURIComponent(orgId)}/github-installations/${encodeURIComponent(id)}/repos`,
  models: "/models",
  modelsForProject: (projectId?: string, refresh?: boolean) => {
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (refresh) params.set("refresh", "true");
    const qs = params.toString();
    return `/models${qs ? `?${qs}` : ""}`;
  },
  tasks: "/tasks",
  task: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}`,
  startTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/start`,
  retryTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/retry`,
  retryWithNewBranchTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/retry-with-new-branch`,
  sendBackTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/send-back`,
  stopTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/stop`,
  pauseTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/pause`,
  resumeTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/resume`,
  steerTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/steer`,
  deleteTask: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}`,
  answerQuestion: (taskId: string, questionId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/questions/${encodeURIComponent(questionId)}/answer`,
  decideApproval: (taskId: string, approvalId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
  decideReview: (taskId: string, reviewId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(reviewId)}/decision`,
  updateReview: (taskId: string, reviewId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(reviewId)}`,
  sendReviewBack: (taskId: string, reviewId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(reviewId)}/send-back`,
  artifacts: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/artifacts`,
  artifactContent: (taskId: string, artifactId: string) =>
    `/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}/content`,
  taskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview`,
  taskPreviewLogs: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/logs`,
  startTaskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/start`,
  stopTaskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/stop`,
  extendTaskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/extend`,
  taskPreviewSession: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/session`,
  promoteTaskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/promote`,
  demoteTaskPreview: (taskId: string) => `/tasks/${encodeURIComponent(taskId)}/preview/demote`,
  projects: "/projects",
  testProjectConnection: "/projects/test-connection",
  // TODO: Add a built-in Onboarding Agent later to inspect a repo and generate ProjectConfigV3 automatically.
  project: (projectId: string) => `/projects/${encodeURIComponent(projectId)}`,
  updateProject: (projectId: string) => `/projects/${encodeURIComponent(projectId)}`,
  deleteProject: (projectId: string) => `/projects/${encodeURIComponent(projectId)}`,
  archiveProject: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/archive`,
  restoreProject: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/restore`,
  updateProjectSettings: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/settings`,
  projectConfig: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/config`,
  projectPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview`,
  projectPreviews: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/previews`,
  startProjectPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/start`,
  stopProjectPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/stop`,
  extendProjectPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/extend`,
  projectPreviewSession: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/session`,
  promoteProjectPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/promote`,
  projectPreviewLogs: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/logs`,
  projectMainPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/main`,
  projectMainPreviewSession: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/main/session`,
  demoteProjectMainPreview: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/preview/main/demote`,
  projectGitHubWorkflows: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/github-workflows`,
  testProjectMcpServer: (projectId: string, serverId: string) =>
    `/projects/${encodeURIComponent(projectId)}/mcp-servers/${encodeURIComponent(serverId)}/test`,
  upsertProjectSecret: (projectId: string, name: string) =>
    `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
  deleteProjectSecret: (projectId: string, name: string) =>
    `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
  projectE2eRuns: (projectId: string) => `/projects/${encodeURIComponent(projectId)}/e2e-runs`,
  e2eRuns: "/e2e-runs",
  e2eRun: (runId: string) => `/e2e-runs/${encodeURIComponent(runId)}`,
  cancelE2eRun: (runId: string) => `/e2e-runs/${encodeURIComponent(runId)}/cancel`,
  e2eRunLogs: (runId: string) => `/e2e-runs/${encodeURIComponent(runId)}/logs`,
  e2eRunArtifactContent: (runId: string, artifactId: string) =>
    `/e2e-runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/content`,
  e2eRunReport: (runId: string, filePath: string) =>
    `/e2e-runs/${encodeURIComponent(runId)}/report/${filePath}`,
  mcp: "/mcp",
  mcpTokens: "/mcp-tokens",
  mcpToken: (tokenId: string) => `/mcp-tokens/${encodeURIComponent(tokenId)}`,
  revokeMcpToken: (tokenId: string) => `/mcp-tokens/${encodeURIComponent(tokenId)}/revoke`,
  oauthRegister: "/oauth/register",
  oauthToken: "/oauth/token",
  oauthRevoke: "/oauth/revoke",
  oauthAuthorizeContext: "/oauth/authorize/context",
  oauthAuthorizeApprove: "/oauth/authorize/approve",
  oauthGrants: "/oauth/grants",
  revokeOauthGrant: (grantId: string) => `/oauth/grants/${encodeURIComponent(grantId)}`,
  events: "/events",
} as const;

export const GitHubConnectionSchema = z.object({
  ok: z.boolean(),
  login: z.string().optional(),
  error: z.string().optional(),
});
export type GitHubConnection = z.infer<typeof GitHubConnectionSchema>;

export const GitHubWorkflowsResponseSchema = z.object({
  workflows: z.array(GitHubWorkflowSummarySchema).default([]),
  error: z.string().nullable().default(null),
});
export type GitHubWorkflowsResponse = z.infer<typeof GitHubWorkflowsResponseSchema>;

export const SandboxImageStatusSchema = z.object({
  ok: z.boolean(),
  warning: z.string().nullable(),
});
export type SandboxImageStatus = z.infer<typeof SandboxImageStatusSchema>;

export const McpServerTestResultSchema = z.object({
  ok: z.boolean(),
  serverName: z.string().nullable().default(null),
  protocolVersion: z.string().nullable().default(null),
  toolCount: z.number().int().nonnegative().default(0),
  toolNames: z.array(z.string()).default([]),
  latencyMs: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
});
export type McpServerTestResult = z.infer<typeof McpServerTestResultSchema>;

export const ProjectSettingsSchema = z.object({
  project: ProjectDetailSchema,
  github: GitHubConnectionSchema,
  githubInstallation: GitHubInstallationDtoSchema.nullable().default(null),
  repos: z.array(ProjectRepoSummarySchema).default([]),
  secrets: z.array(SecretMetaSchema).default([]),
  orgSecrets: z.array(SecretMetaSchema).default([]),
  sandboxImageStatus: SandboxImageStatusSchema.default({ ok: true, warning: null }),
  fakes: z.boolean(),
  activeTasks: z
    .array(z.object({ id: z.string(), title: z.string(), stageId: z.string(), stageKind: TaskStageKindSchema }))
    .default([]),
  activeTaskCount: z.number().int().default(0),
  maxConcurrentTasks: MaxConcurrentTasksSchema.default(DEFAULT_MAX_CONCURRENT_TASKS),
  orgActiveTaskCount: z.number().int().default(0),
  maxOrgConcurrentTasks: MaxConcurrentTasksSchema.default(4),
  mainPreview: ProjectMainPreviewSchema.nullable().default(null),
});
export type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

export const MCP_TOKEN_ROLES = ["read", "write", "admin"] as const;
export const McpTokenRoleSchema = z.enum(MCP_TOKEN_ROLES);
export type McpTokenRole = z.infer<typeof McpTokenRoleSchema>;

export const McpTokenDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  tokenPrefix: z.string(),
  role: McpTokenRoleSchema,
  projectIds: z.array(z.string()).nullable(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type McpTokenDto = z.infer<typeof McpTokenDtoSchema>;

export const CreateMcpTokenSchema = z.object({
  name: z.string().trim().min(1, "Token name is required").max(100),
  role: McpTokenRoleSchema.default("write"),
  projectIds: z.array(z.string().uuid()).min(1).nullable().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});
export type CreateMcpTokenInput = z.output<typeof CreateMcpTokenSchema>;
export type CreateMcpTokenInputRaw = z.input<typeof CreateMcpTokenSchema>;

export const CreateMcpTokenResponseSchema = z.object({
  token: McpTokenDtoSchema,
  rawToken: z.string(),
});
export type CreateMcpTokenResponse = z.infer<typeof CreateMcpTokenResponseSchema>;

export const McpTokensListResponseSchema = z.object({
  tokens: z.array(McpTokenDtoSchema),
  mcpEndpointPath: z.string(),
});
export type McpTokensListResponse = z.infer<typeof McpTokensListResponseSchema>;

export const McpOAuthGrantDtoSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  userId: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  role: McpTokenRoleSchema,
  projectIds: z.array(z.string()).nullable(),
  accessTokenExpiresAt: z.string(),
  refreshTokenExpiresAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type McpOAuthGrantDto = z.infer<typeof McpOAuthGrantDtoSchema>;

export const McpOAuthGrantsListResponseSchema = z.object({
  grants: z.array(McpOAuthGrantDtoSchema),
});
export type McpOAuthGrantsListResponse = z.infer<typeof McpOAuthGrantsListResponseSchema>;

export const McpOAuthAuthorizeContextResponseSchema = z.object({
  clientId: z.string(),
  clientName: z.string(),
  redirectUri: z.string(),
  state: z.string().nullable(),
  scope: z.string().nullable(),
  resource: z.string().nullable(),
  requestedRole: McpTokenRoleSchema,
});
export type McpOAuthAuthorizeContextResponse = z.infer<typeof McpOAuthAuthorizeContextResponseSchema>;

export const McpOAuthApproveInputSchema = z.object({
  clientId: z.string().trim().min(1),
  redirectUri: z.string().trim().min(1),
  codeChallenge: z.string().trim().min(1),
  codeChallengeMethod: z.literal("S256"),
  state: z.string().optional(),
  resource: z.string().optional(),
  orgId: z.string().uuid(),
  role: McpTokenRoleSchema,
  projectIds: z.array(z.string().uuid()).min(1).nullable().optional(),
});
export type McpOAuthApproveInput = z.output<typeof McpOAuthApproveInputSchema>;
export type McpOAuthApproveInputRaw = z.input<typeof McpOAuthApproveInputSchema>;

export const McpOAuthApproveResponseSchema = z.object({
  redirectUrl: z.string(),
});
export type McpOAuthApproveResponse = z.infer<typeof McpOAuthApproveResponseSchema>;

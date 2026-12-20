import {
  API_PATHS,
  AcceptInvitationResponseSchema,
  ApiErrorSchema,
  ArtifactDtoSchema,
  AuthMeResponseSchema,
  AvailableModelsResponseSchema,
  BoardTaskListSchema,
  BoardTaskSchema,
  CreateMcpTokenResponseSchema,
  DeleteProjectResultSchema,
  DeleteTaskResultSchema,
  E2eLogsResponseSchema,
  E2eRunDetailDtoSchema,
  E2eRunSummaryDtoSchema,
  GitHubConnectionSchema,
  GitHubInstallationDtoSchema,
  GitHubInstallationReposResponseSchema,
  GitHubWorkflowsResponseSchema,
  InstallUrlResponseSchema,
  McpOAuthApproveResponseSchema,
  McpOAuthAuthorizeContextResponseSchema,
  McpOAuthGrantsListResponseSchema,
  McpServerTestResultSchema,
  McpTokenDtoSchema,
  McpTokensListResponseSchema,
  OrgInvitationDtoSchema,
  OrgMemberDtoSchema,
  OrgSecretsListResponseSchema,
  OrganizationDetailSchema,
  OrganizationSummarySchema,
  PreviewSessionResponseSchema,
  ProjectConfigV3Schema,
  ProjectMainPreviewSchema,
  ProjectSettingsSchema,
  ProjectSummaryListSchema,
  SandboxImageStatusSchema,
  SecretMetaSchema,
  TaskDetailSchema,
  TaskPreviewDtoSchema,
  type AcceptInvitationResponse,
  type AnswerQuestionInput,
  type ArtifactDto,
  type AuthMeResponse,
  type AvailableModelsResponse,
  type BoardTask,
  type CreateMcpTokenInputRaw,
  type CreateMcpTokenResponse,
  type CreateOrgInvitationInputRaw,
  type CreateOrganizationInputRaw,
  type CreatePreviewSessionInput,
  type CreateProjectInputRaw,
  type CreateTaskInput,
  type DecideReviewInput,
  type DeleteProjectResult,
  type DeleteTaskInput,
  type DeleteTaskResult,
  type DevLoginInput,
  type E2eLogsResponse,
  type E2eRunDetailDto,
  type E2eRunSummaryDto,
  type ExtendPreviewInput,
  type GitHubConnection,
  type GitHubInstallationDto,
  type GitHubInstallationReposResponse,
  type GitHubWorkflowsResponse,
  type HumanReviewInput,
  type InstallUrlResponse,
  type McpOAuthApproveInputRaw,
  type McpOAuthApproveResponse,
  type McpOAuthAuthorizeContextResponse,
  type McpOAuthGrantsListResponse,
  type McpServerTestResult,
  type McpTokenDto,
  type McpTokensListResponse,
  type OrgInvitationDto,
  type OrgMemberDto,
  type OrgSecretsListResponse,
  type OrganizationDetail,
  type OrganizationSummary,
  type PauseTaskInput,
  type PreviewSessionResponse,
  type ProjectMainPreview,
  type ProjectSettings,
  type ProjectSummary,
  type ResumeTaskInput,
  type SandboxImageStatus,
  type SecretMeta,
  type SendReviewBackInput,
  type StartE2eRunInputRaw,
  type StartPreviewInput,
  type StartProjectPreviewInputRaw,
  type SteerTaskInput,
  type StopProjectPreviewInput,
  type SwitchOrgInput,
  type TaskDetail,
  type TaskPreviewDto,
  type TestConnectionInput,
  type UpdateOrgMemberRoleInput,
  type UpdateOrganizationInput,
  type UpdateProjectInputRaw,
  type UpdateProjectSettingsInput,
  type UpdateReviewInput,
  type UpsertSecretInput,
} from "@sdlc-ai/shared";
import { z, type ZodType, type ZodTypeDef } from "zod";

const OkResponseSchema = z.object({ ok: z.literal(true) });
const DeleteOrgResponseSchema = z.object({ ok: z.literal(true), id: z.string().optional() });

export const ProjectConfigResponseSchema = z.object({
  config: ProjectConfigV3Schema,
  configHash: z.string(),
  updatedAt: z.string(),
});
export type ProjectConfigResponse = z.infer<typeof ProjectConfigResponseSchema>;

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export interface ApiClient {
  getAuthMe(): Promise<AuthMeResponse>;
  logout(): Promise<void>;
  switchOrg(input: SwitchOrgInput): Promise<AuthMeResponse>;
  devLogin(input: DevLoginInput): Promise<AuthMeResponse>;
  listOrgs(): Promise<OrganizationSummary[]>;
  createOrg(input: CreateOrganizationInputRaw): Promise<OrganizationDetail>;
  getOrg(orgId: string): Promise<OrganizationDetail>;
  updateOrg(orgId: string, input: UpdateOrganizationInput): Promise<OrganizationDetail>;
  deleteOrg(orgId: string): Promise<void>;
  listOrgMembers(orgId: string): Promise<OrgMemberDto[]>;
  updateOrgMemberRole(orgId: string, userId: string, input: UpdateOrgMemberRoleInput): Promise<OrgMemberDto>;
  removeOrgMember(orgId: string, userId: string): Promise<void>;
  listOrgInvitations(orgId: string): Promise<OrgInvitationDto[]>;
  createOrgInvitation(orgId: string, input: CreateOrgInvitationInputRaw): Promise<OrgInvitationDto>;
  deleteOrgInvitation(orgId: string, invitationId: string): Promise<void>;
  acceptInvitation(token: string): Promise<AcceptInvitationResponse>;
  listOrgSecrets(orgId: string): Promise<OrgSecretsListResponse>;
  upsertOrgSecret(orgId: string, name: string, input: UpsertSecretInput): Promise<SecretMeta>;
  deleteOrgSecret(orgId: string, name: string): Promise<void>;
  getGitHubAppInstallUrl(orgId: string, returnTo?: string): Promise<InstallUrlResponse>;
  listGitHubInstallations(orgId: string): Promise<GitHubInstallationDto[]>;
  listGitHubInstallationRepos(orgId: string, installationId: string): Promise<GitHubInstallationReposResponse>;
  deleteGitHubInstallation(orgId: string, installationId: string): Promise<void>;
  listProjects(): Promise<ProjectSummary[]>;
  testProjectConnection(input: TestConnectionInput): Promise<GitHubConnection>;
  createProject(input: CreateProjectInputRaw): Promise<ProjectSettings>;
  updateProject(projectId: string, input: UpdateProjectInputRaw): Promise<ProjectSettings>;
  getProjectConfig(projectId: string): Promise<ProjectConfigResponse>;
  getProjectGitHubWorkflows(projectId: string): Promise<GitHubWorkflowsResponse>;
  testProjectMcpServer(projectId: string, serverId: string): Promise<McpServerTestResult>;
  getProjectImageStatus(projectId: string): Promise<SandboxImageStatus>;
  archiveProject(projectId: string): Promise<ProjectSettings>;
  restoreProject(projectId: string): Promise<ProjectSettings>;
  deleteProject(projectId: string): Promise<DeleteProjectResult>;
  upsertProjectSecret(projectId: string, name: string, input: UpsertSecretInput): Promise<SecretMeta>;
  deleteProjectSecret(projectId: string, name: string): Promise<void>;
  listTasks(projectId: string): Promise<BoardTask[]>;
  createTask(input: CreateTaskInput): Promise<BoardTask>;
  startTask(taskId: string): Promise<BoardTask>;
  answerQuestion(taskId: string, questionId: string, input: AnswerQuestionInput): Promise<BoardTask>;
  /** The Task with every Agent Run, Test Run, Question, Review, Approval, Deployment, Artifact, and Event. */
  getTask(taskId: string): Promise<TaskDetail>;
  retryTask(taskId: string): Promise<TaskDetail>;
  retryWithNewBranchTask(taskId: string): Promise<TaskDetail>;
  sendBackTask(taskId: string): Promise<TaskDetail>;
  /** Cancels the Task's live runs and parks it FAILED with "Stopped by operator". */
  stopTask(taskId: string): Promise<TaskDetail>;
  /** Pauses active LLM agent run(s) on the Task. */
  pauseTask(taskId: string, input?: PauseTaskInput): Promise<TaskDetail>;
  /** Resumes PAUSED LLM agent run(s) on the Task. */
  resumeTask(taskId: string, input?: ResumeTaskInput): Promise<TaskDetail>;
  /** Sends a steering instruction to an active or paused LLM agent run on the Task. */
  steerTask(taskId: string, input: SteerTaskInput): Promise<TaskDetail>;
  /** Deletes the Task (stopping it first), optionally closing its GitHub issue/PR. */
  deleteTask(taskId: string, input: DeleteTaskInput): Promise<DeleteTaskResult>;
  /** Decides an explicit Approval row. Returns the refreshed TaskDetail. */
  decideApproval(taskId: string, approvalId: string, input: HumanReviewInput): Promise<TaskDetail>;
  /** Decides the active HUMAN_REVIEW stage directly. Returns the refreshed TaskDetail. */
  humanReview(taskId: string, input: HumanReviewInput): Promise<TaskDetail>;
  /** Accept a Review as valid or reject it as invalid, with a comment. Persists on the Review; never moves the Task. */
  decideReview(taskId: string, reviewId: string, input: DecideReviewInput): Promise<TaskDetail>;
  /** Curate a Review's verdict/findings. Persists on the Review; never moves the Task. */
  updateReview(taskId: string, reviewId: string, input: UpdateReviewInput): Promise<TaskDetail>;
  /** Send one (possibly edited) Review back to the Developer. Rejects the pending Approval and moves back to DEVELOPMENT. */
  sendReviewBack(taskId: string, reviewId: string, input: SendReviewBackInput): Promise<TaskDetail>;
  /** The Project, its GitHub connection, Secrets hints, and ProjectConfigV3. */
  getProjectSettings(projectId: string): Promise<ProjectSettings>;
  /** Lists available OpenCode models (optionally scoped to a project). */
  listModels(projectId?: string, refresh?: boolean): Promise<AvailableModelsResponse>;
  /** Updates project settings (concurrency limit and/or agent models). Returns the refreshed Settings. */
  updateProjectSettings(projectId: string, input: UpdateProjectSettingsInput): Promise<ProjectSettings>;
  /** Updates the max concurrent Tasks limit. Returns the refreshed Settings. */
  updateMaxConcurrentTasks(projectId: string, limit: number): Promise<ProjectSettings>;
  /** Lists Artifacts for a Task. */
  listArtifacts(taskId: string): Promise<ArtifactDto[]>;
  /** Reads a text Artifact (a LOG or DIFF) in full. */
  fetchArtifactText(taskId: string, artifactId: string): Promise<string>;
  /** Absolute URL that streams an Artifact's bytes; used for images, reports, and downloads. */
  artifactContentUrl(taskId: string, artifactId: string): string;
  /**
   * Absolute URL of one file inside a Test Run's Playwright report directory.
   * Unlike `artifactContentUrl` this keeps the report's own directory shape, so
   * the relative `data/*.webm` attachment links inside the report HTML resolve.
   */
  testRunReportUrl(taskId: string, testRunId: string, filePath: string): string;
  /** Absolute URL of the SSE endpoint; optionally scoped by `projectId` and/or `taskId`. */
  eventsUrl(scope?: { projectId?: string; taskId?: string }): string;
  /** Absolute URL of the live preview service logs SSE endpoint for one task. */
  previewLogsUrl(taskId: string): string;
  getTaskPreview(taskId: string): Promise<TaskPreviewDto | null>;
  startTaskPreview(taskId: string, input?: StartPreviewInput): Promise<TaskPreviewDto>;
  stopTaskPreview(taskId: string): Promise<TaskPreviewDto | null>;
  extendTaskPreview(taskId: string, input?: ExtendPreviewInput): Promise<TaskPreviewDto>;
  createTaskPreviewSession(taskId: string, input?: CreatePreviewSessionInput): Promise<PreviewSessionResponse>;
  promoteTaskPreview(taskId: string): Promise<TaskPreviewDto>;
  demoteTaskPreview(taskId: string): Promise<TaskPreviewDto | null>;
  getProjectMainPreview(projectId: string): Promise<ProjectMainPreview>;
  createProjectMainPreviewSession(projectId: string): Promise<PreviewSessionResponse>;
  demoteProjectMainPreview(projectId: string): Promise<ProjectMainPreview>;
  projectPreviewLogsUrl(projectId: string, branchName?: string): string;
  getProjectPreview(projectId: string, branchName?: string): Promise<TaskPreviewDto | null>;
  startProjectPreview(projectId: string, input?: StartProjectPreviewInputRaw): Promise<TaskPreviewDto>;
  stopProjectPreview(projectId: string, input?: StopProjectPreviewInput): Promise<TaskPreviewDto | null>;
  extendProjectPreview(projectId: string, input?: ExtendPreviewInput): Promise<TaskPreviewDto>;
  createProjectPreviewSession(projectId: string, input?: CreatePreviewSessionInput): Promise<PreviewSessionResponse>;
  promoteProjectPreview(projectId: string): Promise<TaskPreviewDto>;
  listMcpTokens(): Promise<McpTokensListResponse>;
  createMcpToken(input: CreateMcpTokenInputRaw): Promise<CreateMcpTokenResponse>;
  revokeMcpToken(tokenId: string): Promise<McpTokenDto>;
  deleteMcpToken(tokenId: string): Promise<void>;
  getOAuthAuthorizeContext(params: URLSearchParams): Promise<McpOAuthAuthorizeContextResponse>;
  approveOAuthAuthorize(input: McpOAuthApproveInputRaw): Promise<McpOAuthApproveResponse>;
  listOAuthGrants(): Promise<McpOAuthGrantsListResponse>;
  revokeOAuthGrant(grantId: string): Promise<void>;
  listProjectE2eRuns(projectId: string, limit?: number): Promise<E2eRunSummaryDto[]>;
  startProjectE2eRun(projectId: string, input: StartE2eRunInputRaw): Promise<E2eRunDetailDto>;
  getE2eRun(runId: string): Promise<E2eRunDetailDto>;
  cancelE2eRun(runId: string): Promise<E2eRunDetailDto>;
  getE2eRunLogs(runId: string, lines?: number): Promise<E2eLogsResponse>;
  e2eRunArtifactContentUrl(runId: string, artifactId: string): string;
  e2eRunReportUrl(runId: string, filePath: string): string;
}

export interface ApiClientOptions {
  origin: string;
  fetch?: typeof globalThis.fetch;
  /**
   * Called for every 401 response except the session probe itself
   * (`/auth/me`) and logout, so the app can re-validate the session once and
   * send the user to sign in when it has expired mid-use.
   */
  onUnauthorized?: (path: string) => void;
}

export function createApiClient({ origin, fetch = globalThis.fetch, onUnauthorized }: ApiClientOptions): ApiClient {
  const baseOrigin = origin.replace(/\/+$/, "");

  async function toRequestError(res: Response, path: string): Promise<ApiRequestError> {
    const error = await parseRequestError(res, path);
    if (error.status === 401 && onUnauthorized && !isSessionProbePath(path)) {
      try {
        onUnauthorized(path);
      } catch {
        // A failing listener must never mask the original request error.
      }
    }
    return error;
  }

  async function request<T>(path: string, schema: ZodType<T, ZodTypeDef, unknown>, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (typeof init?.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await fetch(`${baseOrigin}${path}`, {
      ...init,
      credentials: init?.credentials ?? "include",
      headers,
    });
    if (!res.ok) throw await toRequestError(res, path);
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new ApiRequestError(res.status, `Unexpected non-JSON response from ${path}`, "INVALID_JSON");
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(`Invalid response from ${path}: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`);
    }
    return parsed.data;
  }

  const post = <T>(path: string, schema: ZodType<T, ZodTypeDef, unknown>, body?: unknown) =>
    request(path, schema, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

  return {
    getAuthMe: () => request(API_PATHS.authMe, AuthMeResponseSchema),
    logout: async () => {
      await post(API_PATHS.authLogout, OkResponseSchema);
    },
    switchOrg: (input) => post(API_PATHS.authSwitchOrg, AuthMeResponseSchema, input),
    devLogin: (input) => post(API_PATHS.authDevLogin, AuthMeResponseSchema, input),
    listOrgs: () => request(API_PATHS.orgs, z.array(OrganizationSummarySchema)),
    createOrg: (input) => post(API_PATHS.orgs, OrganizationDetailSchema, input),
    getOrg: (orgId) => request(API_PATHS.org(orgId), OrganizationDetailSchema),
    updateOrg: (orgId, input) =>
      request(API_PATHS.org(orgId), OrganizationDetailSchema, { method: "PATCH", body: JSON.stringify(input) }),
    deleteOrg: async (orgId) => {
      await request(API_PATHS.org(orgId), DeleteOrgResponseSchema, { method: "DELETE" });
    },
    listOrgMembers: (orgId) => request(API_PATHS.orgMembers(orgId), z.array(OrgMemberDtoSchema)),
    updateOrgMemberRole: (orgId, userId, input) =>
      request(API_PATHS.orgMember(orgId, userId), OrgMemberDtoSchema, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    removeOrgMember: async (orgId, userId) => {
      await request(API_PATHS.orgMember(orgId, userId), OkResponseSchema, { method: "DELETE" });
    },
    listOrgInvitations: (orgId) => request(API_PATHS.orgInvitations(orgId), z.array(OrgInvitationDtoSchema)),
    createOrgInvitation: (orgId, input) => post(API_PATHS.orgInvitations(orgId), OrgInvitationDtoSchema, input),
    deleteOrgInvitation: async (orgId, invitationId) => {
      await request(API_PATHS.orgInvitation(orgId, invitationId), OkResponseSchema, { method: "DELETE" });
    },
    acceptInvitation: (token) => post(API_PATHS.acceptInvitation(token), AcceptInvitationResponseSchema),
    listOrgSecrets: (orgId) => request(API_PATHS.orgSecrets(orgId), OrgSecretsListResponseSchema),
    upsertOrgSecret: (orgId, name, input) =>
      request(API_PATHS.orgSecret(orgId, name), SecretMetaSchema, { method: "PUT", body: JSON.stringify(input) }),
    deleteOrgSecret: async (orgId, name) => {
      await request(API_PATHS.orgSecret(orgId, name), OkResponseSchema, { method: "DELETE" });
    },
    getGitHubAppInstallUrl: (orgId, returnTo) => {
      const qs = returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : "";
      return request(`${API_PATHS.orgGitHubAppInstallUrl(orgId)}${qs}`, InstallUrlResponseSchema);
    },
    listGitHubInstallations: (orgId) =>
      request(API_PATHS.orgGitHubInstallations(orgId), z.array(GitHubInstallationDtoSchema)),
    listGitHubInstallationRepos: (orgId, installationId) =>
      request(API_PATHS.orgGitHubInstallationRepos(orgId, installationId), GitHubInstallationReposResponseSchema),
    deleteGitHubInstallation: async (orgId, installationId) => {
      await request(API_PATHS.orgGitHubInstallation(orgId, installationId), OkResponseSchema, { method: "DELETE" });
    },
    listProjects: () => request(API_PATHS.projects, ProjectSummaryListSchema),
    testProjectConnection: (input) => post(API_PATHS.testProjectConnection, GitHubConnectionSchema, input),
    createProject: (input) => post(API_PATHS.projects, ProjectSettingsSchema, input),
    updateProject: (projectId, input) =>
      request(API_PATHS.updateProject(projectId), ProjectSettingsSchema, { method: "PATCH", body: JSON.stringify(input) }),
    getProjectConfig: (projectId) => request(API_PATHS.projectConfig(projectId), ProjectConfigResponseSchema),
    getProjectGitHubWorkflows: (projectId) =>
      request(API_PATHS.projectGitHubWorkflows(projectId), GitHubWorkflowsResponseSchema),
    testProjectMcpServer: (projectId, serverId) =>
      post(API_PATHS.testProjectMcpServer(projectId, serverId), McpServerTestResultSchema),
    getProjectImageStatus: (projectId) => request(`${API_PATHS.project(projectId)}/image-status`, SandboxImageStatusSchema),
    archiveProject: (projectId) => post(API_PATHS.archiveProject(projectId), ProjectSettingsSchema),
    restoreProject: (projectId) => post(API_PATHS.restoreProject(projectId), ProjectSettingsSchema),
    deleteProject: (projectId) => request(API_PATHS.deleteProject(projectId), DeleteProjectResultSchema, { method: "DELETE" }),
    upsertProjectSecret: (projectId, name, input) =>
      request(API_PATHS.upsertProjectSecret(projectId, name), SecretMetaSchema, { method: "PUT", body: JSON.stringify(input) }),
    deleteProjectSecret: async (projectId, name) => {
      await request(API_PATHS.deleteProjectSecret(projectId, name), OkResponseSchema, { method: "DELETE" });
    },
    listTasks: (projectId) => request(`${API_PATHS.tasks}?projectId=${encodeURIComponent(projectId)}`, BoardTaskListSchema),
    createTask: (input) => post(API_PATHS.tasks, BoardTaskSchema, input),
    startTask: (taskId) => post(API_PATHS.startTask(taskId), BoardTaskSchema),
    answerQuestion: (taskId, questionId, input) => post(API_PATHS.answerQuestion(taskId, questionId), BoardTaskSchema, input),
    getTask: (taskId) => request(API_PATHS.task(taskId), TaskDetailSchema),
    retryTask: (taskId) => post(API_PATHS.retryTask(taskId), TaskDetailSchema),
    retryWithNewBranchTask: (taskId) => post(API_PATHS.retryWithNewBranchTask(taskId), TaskDetailSchema),
    sendBackTask: (taskId) => post(API_PATHS.sendBackTask(taskId), TaskDetailSchema),
    stopTask: (taskId) => post(API_PATHS.stopTask(taskId), TaskDetailSchema),
    pauseTask: (taskId, input = {}) => post(API_PATHS.pauseTask(taskId), TaskDetailSchema, input),
    resumeTask: (taskId, input = {}) => post(API_PATHS.resumeTask(taskId), TaskDetailSchema, input),
    steerTask: (taskId, input) => post(API_PATHS.steerTask(taskId), TaskDetailSchema, input),
    deleteTask: (taskId, input) => request(API_PATHS.deleteTask(taskId), DeleteTaskResultSchema, { method: "DELETE", body: JSON.stringify(input) }),
    decideApproval: (taskId, approvalId, input) => post(API_PATHS.decideApproval(taskId, approvalId), TaskDetailSchema, input),
    humanReview: (taskId, input) => post(`${API_PATHS.task(taskId)}/human-review`, TaskDetailSchema, input),
    decideReview: (taskId, reviewId, input) => post(API_PATHS.decideReview(taskId, reviewId), TaskDetailSchema, input),
    updateReview: (taskId, reviewId, input) => request(API_PATHS.updateReview(taskId, reviewId), TaskDetailSchema, { method: "PATCH", body: JSON.stringify(input) }),
    sendReviewBack: (taskId, reviewId, input) => post(API_PATHS.sendReviewBack(taskId, reviewId), TaskDetailSchema, input),
    getProjectSettings: (projectId) => request(API_PATHS.project(projectId), ProjectSettingsSchema),
    listModels: (projectId, refresh) =>
      request(API_PATHS.modelsForProject(projectId, refresh), AvailableModelsResponseSchema),
    updateProjectSettings: (projectId, input) =>
      request(API_PATHS.updateProjectSettings(projectId), ProjectSettingsSchema, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    updateMaxConcurrentTasks: (projectId, limit) => {
      const body: UpdateProjectSettingsInput = { maxConcurrentTasks: limit };
      return request(API_PATHS.updateProjectSettings(projectId), ProjectSettingsSchema, { method: "PATCH", body: JSON.stringify(body) });
    },
    listArtifacts: (taskId) => request(API_PATHS.artifacts(taskId), z.array(ArtifactDtoSchema)),
    fetchArtifactText: async (taskId, artifactId) => {
      const path = API_PATHS.artifactContent(taskId, artifactId);
      const res = await fetch(`${baseOrigin}${path}`, { credentials: "include" });
      if (!res.ok) throw await toRequestError(res, path);
      return res.text();
    },
    artifactContentUrl: (taskId, artifactId) => `${baseOrigin}${API_PATHS.artifactContent(taskId, artifactId)}`,
    testRunReportUrl: (taskId, testRunId, filePath) => `${baseOrigin}${testRunReportPath(taskId, testRunId, filePath)}`,
    eventsUrl: (scope) => {
      const params = new URLSearchParams();
      if (scope?.projectId) params.set("projectId", scope.projectId);
      if (scope?.taskId) params.set("taskId", scope.taskId);
      const qs = params.toString();
      return `${baseOrigin}${API_PATHS.events}${qs ? `?${qs}` : ""}`;
    },
    previewLogsUrl: (taskId) => `${baseOrigin}${API_PATHS.taskPreviewLogs(taskId)}`,
    getTaskPreview: (taskId) => request(API_PATHS.taskPreview(taskId), TaskPreviewDtoSchema.nullable()),
    startTaskPreview: (taskId, input = {}) =>
      post(API_PATHS.startTaskPreview(taskId), TaskPreviewDtoSchema, input),
    stopTaskPreview: (taskId) => post(API_PATHS.stopTaskPreview(taskId), TaskPreviewDtoSchema.nullable()),
    extendTaskPreview: (taskId, input = { minutes: 30 }) =>
      post(API_PATHS.extendTaskPreview(taskId), TaskPreviewDtoSchema, input),
    createTaskPreviewSession: (taskId, input = { target: "task" }) =>
      post(API_PATHS.taskPreviewSession(taskId), PreviewSessionResponseSchema, input),
    promoteTaskPreview: (taskId) => post(API_PATHS.promoteTaskPreview(taskId), TaskPreviewDtoSchema),
    demoteTaskPreview: (taskId) => post(API_PATHS.demoteTaskPreview(taskId), TaskPreviewDtoSchema.nullable()),
    getProjectMainPreview: (projectId) => request(API_PATHS.projectMainPreview(projectId), ProjectMainPreviewSchema),
    createProjectMainPreviewSession: (projectId) =>
      post(API_PATHS.projectMainPreviewSession(projectId), PreviewSessionResponseSchema),
    demoteProjectMainPreview: (projectId) =>
      post(API_PATHS.demoteProjectMainPreview(projectId), ProjectMainPreviewSchema),
    projectPreviewLogsUrl: (projectId, branchName) => {
      const qs = branchName ? `?branchName=${encodeURIComponent(branchName)}` : "";
      return `${baseOrigin}${API_PATHS.projectPreviewLogs(projectId)}${qs}`;
    },
    getProjectPreview: (projectId, branchName) => {
      const qs = branchName ? `?branchName=${encodeURIComponent(branchName)}` : "";
      return request(`${API_PATHS.projectPreview(projectId)}${qs}`, TaskPreviewDtoSchema.nullable());
    },
    startProjectPreview: (projectId, input = {}) =>
      post(API_PATHS.startProjectPreview(projectId), TaskPreviewDtoSchema, input),
    stopProjectPreview: (projectId, input = {}) =>
      post(API_PATHS.stopProjectPreview(projectId), TaskPreviewDtoSchema.nullable(), input),
    extendProjectPreview: (projectId, input = { minutes: 30 }) =>
      post(API_PATHS.extendProjectPreview(projectId), TaskPreviewDtoSchema, input),
    createProjectPreviewSession: (projectId, input = { target: "task" }) =>
      post(API_PATHS.projectPreviewSession(projectId), PreviewSessionResponseSchema, input),
    promoteProjectPreview: (projectId) => post(API_PATHS.promoteProjectPreview(projectId), TaskPreviewDtoSchema),
    listMcpTokens: () => request(API_PATHS.mcpTokens, McpTokensListResponseSchema),
    createMcpToken: (input) => post(API_PATHS.mcpTokens, CreateMcpTokenResponseSchema, input),
    revokeMcpToken: (tokenId) => post(API_PATHS.revokeMcpToken(tokenId), McpTokenDtoSchema),
    deleteMcpToken: async (tokenId) => {
      await request(API_PATHS.mcpToken(tokenId), OkResponseSchema, { method: "DELETE" });
    },
    getOAuthAuthorizeContext: (params) => {
      const qs = params.toString();
      return request(
        `${API_PATHS.oauthAuthorizeContext}${qs ? `?${qs}` : ""}`,
        McpOAuthAuthorizeContextResponseSchema,
      );
    },
    approveOAuthAuthorize: (input) =>
      post(API_PATHS.oauthAuthorizeApprove, McpOAuthApproveResponseSchema, input),
    listOAuthGrants: () => request(API_PATHS.oauthGrants, McpOAuthGrantsListResponseSchema),
    revokeOAuthGrant: async (grantId) => {
      await request(API_PATHS.revokeOauthGrant(grantId), OkResponseSchema, { method: "DELETE" });
    },
    listProjectE2eRuns: (projectId, limit) => {
      const qs = limit ? `?limit=${limit}` : "";
      return request(`${API_PATHS.projectE2eRuns(projectId)}${qs}`, z.array(E2eRunSummaryDtoSchema));
    },
    startProjectE2eRun: (projectId, input) => post(API_PATHS.projectE2eRuns(projectId), E2eRunDetailDtoSchema, input),
    getE2eRun: (runId) => request(API_PATHS.e2eRun(runId), E2eRunDetailDtoSchema),
    cancelE2eRun: (runId) => post(API_PATHS.cancelE2eRun(runId), E2eRunDetailDtoSchema),
    getE2eRunLogs: (runId, lines = 300) =>
      request(`${API_PATHS.e2eRunLogs(runId)}?lines=${lines}`, E2eLogsResponseSchema),
    e2eRunArtifactContentUrl: (runId, artifactId) =>
      `${baseOrigin}${API_PATHS.e2eRunArtifactContent(runId, artifactId)}`,
    e2eRunReportUrl: (runId, filePath) => `${baseOrigin}${e2eRunReportPath(runId, filePath)}`,
  };
}

function e2eRunReportPath(runId: string, filePath: string): string {
  const encoded = filePath
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `/e2e-runs/${encodeURIComponent(runId)}/report/${encoded}`;
}

/**
 * Path of the Test Run report route. Not in the shared `API_PATHS` table because
 * the trailing segment is a whole sub-path, not one id: each segment is encoded
 * individually so the `/` separators survive into the server's wildcard capture.
 */
function testRunReportPath(taskId: string, testRunId: string, filePath: string): string {
  const encoded = filePath
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `/tasks/${encodeURIComponent(taskId)}/test-runs/${encodeURIComponent(testRunId)}/report/${encoded}`;
}

function isSessionProbePath(path: string): boolean {
  const pathname = path.split("?")[0];
  return pathname === API_PATHS.authMe || pathname === API_PATHS.authLogout;
}

/** Readable fallbacks for error statuses that may arrive without a JSON `{ error }` body (proxy, body-limit, rate limiter). */
const STATUS_FALLBACK_MESSAGES: Readonly<Record<number, string>> = {
  401: "Authentication required",
  403: "You do not have permission to do that",
  404: "Not found",
  409: "Conflict: this was changed or already exists. Refresh and try again",
  413: "The request is too large",
  429: "Too many requests. Wait a moment and try again",
  502: "The server is temporarily unavailable",
  503: "The server is temporarily unavailable",
  504: "The server took too long to respond",
};

/**
 * Builds the error for a non-2xx response. Any status carrying the API's
 * `{ error, code? }` body surfaces that message and code; otherwise a
 * status-specific fallback is used so the UI never shows a bare "429 /path".
 */
export async function parseRequestError(res: Response, path: string): Promise<ApiRequestError> {
  const body: unknown = await res.json().catch(() => null);
  const parsed = ApiErrorSchema.safeParse(body);
  if (parsed.success) return new ApiRequestError(res.status, parsed.data.error, parsed.data.code);
  const fallback = STATUS_FALLBACK_MESSAGES[res.status];
  return new ApiRequestError(res.status, fallback ? `${fallback} (${res.status})` : `${res.status} ${path}`);
}

export const BE_ORIGIN = import.meta.env.VITE_BE_ORIGIN ?? "/api";

import type {
  DeployProviderKind,
  DeployTargetConfig,
  DeploymentStatus,
  GitHubWorkflowSummary,
  PreviewLogLine,
  SandboxImageStatus,
  Sidecar,
  StageKind,
} from "@sdlc-ai/shared";

// ---- ExecutionPlane ---------------------------------------------------------

export type SidecarConfig = Sidecar;

export interface ResourceLimits {
  cpu: number;
  memoryMb: number;
}

export interface SandboxLaunchParams {
  sandboxId: string;
  sandboxSpecUrl: string;
  sandboxToken: string;
}

export interface LaunchRunRequest {
  orgId: string;
  efsAccessPointId?: string;
  runId: string;
  taskId: string;
  projectId: string;
  projectSlug: string;
  stageId: string;
  stageKind: StageKind;
  image: string;
  resources: ResourceLimits;
  sidecars: SidecarConfig[];
  env: Record<string, string>;
  resolvedSecrets: Record<string, string>;
  runSpecUrl: string;
  runToken: string;
  publishPort?: number;
  sandbox?: SandboxLaunchParams;
}

export interface ExecutionHandle {
  executionRef: string;
}

export interface PreviewEndpoint {
  host: string;
  port: number;
}

export interface SidecarLogLine {
  service: string;
  stream: "stdout" | "stderr";
  line: string;
  at: string;
}

export interface StreamSidecarLogsInput {
  runId: string;
  executionRef: string;
  sidecars: readonly string[];
  onLine: (entry: SidecarLogLine) => void;
  signal: AbortSignal;
}

export interface ReadPreviewLogsSnapshotInput {
  runId: string;
  executionRef: string;
  services: readonly string[];
  sidecars?: readonly string[];
  signal?: AbortSignal;
}

export type ExecutionState = "RUNNING" | "EXITED" | "MISSING";

export interface ExecutionStatus {
  state: ExecutionState;
  exitCode?: number | null;
  error?: string | null;
}

export type ExecutionPlaneKind = "local-docker" | "ecs" | "fake";

export interface ExecutionPlaneCapabilities {
  /** True when workers keep running independently of the API process (e.g. AWS Fargate). */
  readonly survivesApiRestart: boolean;
  /** How long the reconciler tolerates a run without an execution ref before failing it. */
  readonly reconcileGraceMs: number;
}

export interface ExecutionPlane {
  readonly kind: ExecutionPlaneKind;
  readonly capabilities: ExecutionPlaneCapabilities;
  launch(req: LaunchRunRequest): Promise<ExecutionHandle>;
  stop(executionRef: string): Promise<void>;
  inspect(executionRef: string): Promise<ExecutionStatus>;
  resolvePreviewEndpoint(executionRef: string, containerPort: number): Promise<PreviewEndpoint | null>;
  streamSidecarLogs?(input: StreamSidecarLogsInput): Promise<void>;
  readPreviewLogsSnapshot?(input: ReadPreviewLogsSnapshotInput): Promise<PreviewLogLine[]>;
  sweepOrphans(activeExecutionRefs: Set<string>): Promise<void>;
  checkRuntimeHealth(): Promise<SandboxImageStatus>;
  onControlPlaneShutdown(): Promise<void>;
}

// ---- ArtifactStore ----------------------------------------------------------

export interface PutArtifactResult {
  storageKey: string;
  sizeBytes: number;
  contentType: string;
}

export interface GetArtifactStreamResult {
  stream: NodeJS.ReadableStream;
  contentType?: string;
  sizeBytes?: number;
}

export interface ArtifactStore {
  put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType: string,
  ): Promise<PutArtifactResult>;
  getStream(key: string): Promise<GetArtifactStreamResult>;
  deletePrefix(prefix: string): Promise<void>;
}

// ---- VcsProvider ------------------------------------------------------------

export interface VcsCreateIssueInput {
  owner: string;
  repo: string;
  title: string;
  body: string;
}

export interface VcsIssueRef {
  number: number;
  url: string;
}

export interface VcsIssueDetail {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
}

export interface VcsCreateOrUpdatePrInput {
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface VcsPrRef {
  number: number;
  url: string;
  created: boolean;
}

export interface VcsPrDetail {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  head: string;
  base: string;
  merged: boolean;
  /** Merge commit SHA once `merged` is true; absent or null while unmerged or when the provider does not report it. */
  mergeCommitSha?: string | null;
}

export interface VcsMergePrInput {
  owner: string;
  repo: string;
  pullNumber: number;
  commitTitle?: string;
  mergeMethod?: "merge" | "squash" | "rebase";
}

export interface VcsConnectionStatus {
  ok: boolean;
  login?: string;
  error?: string;
}

export interface VcsCheckAnnotation {
  path: string;
  startLine: number;
  level: string;
  message: string;
}

export interface VcsCheckRun {
  id: string;
  name: string;
  source: "check_run" | "commit_status";
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  htmlUrl: string | null;
  title: string | null;
  summary: string | null;
  annotations: VcsCheckAnnotation[];
}

export interface VcsProvider {
  createIssue(input: VcsCreateIssueInput, token: string): Promise<VcsIssueRef>;
  getIssue(input: { owner: string; repo: string; issueNumber: number }, token: string): Promise<VcsIssueDetail>;
  commentOnIssue(
    input: { owner: string; repo: string; issueNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }>;
  closeIssue(input: { owner: string; repo: string; issueNumber: number }, token: string): Promise<void>;
  createOrUpdatePr(input: VcsCreateOrUpdatePrInput, token: string): Promise<VcsPrRef>;
  getPullRequest(input: { owner: string; repo: string; pullNumber: number }, token: string): Promise<VcsPrDetail>;
  commentOnPr(
    input: { owner: string; repo: string; pullNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }>;
  closePullRequest(input: { owner: string; repo: string; pullNumber: number }, token: string): Promise<void>;
  mergePr(input: VcsMergePrInput, token: string): Promise<{ sha: string }>;
  deleteBranch(input: { owner: string; repo: string; branch: string }, token: string): Promise<void>;
  branchExists(input: { owner: string; repo: string; branch: string }, token: string): Promise<boolean>;
  getBranchHeadSha(input: { owner: string; repo: string; branch: string }, token: string): Promise<string | null>;
  getDefaultBranchSha(
    input: { owner: string; repo: string; defaultBranch: string },
    token: string,
  ): Promise<string>;
  listChangedFilesOnBranch(
    input: { owner: string; repo: string; base: string; head: string },
    token: string,
  ): Promise<string[]>;
  getPullRequestFiles(input: { owner: string; repo: string; pullNumber: number }, token: string): Promise<string[]>;
  listCommitChecks(input: { owner: string; repo: string; ref: string }, token: string): Promise<VcsCheckRun[]>;
  listWorkflows(
    input: { owner: string; repo: string; ref?: string },
    token: string,
  ): Promise<GitHubWorkflowSummary[]>;
  testConnection(input: { owner: string; repo: string }, token: string): Promise<VcsConnectionStatus>;
}

// ---- DeployProvider ---------------------------------------------------------

export interface DeployPollContext {
  owner: string;
  repo: string;
  secrets: Record<string, string>;
  vcsToken?: string;
  fetch?: typeof fetch;
}

export interface DeployPollResult {
  status: DeploymentStatus;
  url: string | null;
  providerRef: string | null;
  error?: string | null;
}

export interface DeployProvider {
  readonly id: DeployProviderKind;
  triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    context: DeployPollContext,
  ): Promise<DeployPollResult>;
}

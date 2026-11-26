import type {
  DeployProviderKind,
  DeployTargetConfig,
  DeploymentStatus,
  Sidecar,
  StageKind,
} from "@sdlc-ai/shared";

// ---- ExecutionPlane ---------------------------------------------------------

export type SidecarConfig = Sidecar;

export interface ResourceLimits {
  cpu: number;
  memoryMb: number;
}

export interface LaunchRunRequest {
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
}

export interface ExecutionHandle {
  executionRef: string;
}

export type ExecutionState = "RUNNING" | "EXITED" | "MISSING";

export interface ExecutionStatus {
  state: ExecutionState;
  exitCode?: number | null;
  error?: string | null;
}

export interface ExecutionPlane {
  launch(req: LaunchRunRequest): Promise<ExecutionHandle>;
  stop(executionRef: string): Promise<void>;
  inspect(executionRef: string): Promise<ExecutionStatus>;
  sweepOrphans(activeExecutionRefs: Set<string>): Promise<void>;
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

export interface VcsProvider {
  createIssue(input: VcsCreateIssueInput, token: string): Promise<VcsIssueRef>;
  commentOnIssue(
    input: { owner: string; repo: string; issueNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }>;
  createOrUpdatePr(input: VcsCreateOrUpdatePrInput, token: string): Promise<VcsPrRef>;
  commentOnPr(
    input: { owner: string; repo: string; pullNumber: number; body: string },
    token: string,
  ): Promise<{ id: number; url: string }>;
  mergePr(input: VcsMergePrInput, token: string): Promise<{ sha: string }>;
  branchExists(input: { owner: string; repo: string; branch: string }, token: string): Promise<boolean>;
  getDefaultBranchSha(
    input: { owner: string; repo: string; defaultBranch: string },
    token: string,
  ): Promise<string>;
  testConnection(input: { owner: string; repo: string }, token: string): Promise<VcsConnectionStatus>;
}

// ---- DeployProvider ---------------------------------------------------------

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
    secrets: Record<string, string>,
  ): Promise<DeployPollResult>;
}

import type {
  BoardTask,
  CreateTaskInput,
  DecideReviewInput,
  DeleteTaskInput,
  DeleteTaskResult,
  HumanReviewInput,
  PauseTaskInput,
  ProjectConfigV3,
  ResumeTaskInput,
  RunSpec,
  SendReviewBackInput,
  SteerTaskInput,
  TaskDetail,
  UpdateReviewInput,
  WorkerChatBatch,
  WorkerCompletePayload,
  WorkerControlResponse,
  WorkerLogBatch,
  WorkerStateReport,
} from "@sdlc-ai/shared";
import type { TaskRow } from "../db/schema.js";
import {
  FORBIDDEN_WORKER_SECRET_NAMES,
  TaskSandboxManager,
  extractProviderSecretNames,
} from "../execution/sandbox-manager.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import type { RecordArtifactInput } from "../routes/internal.js";
import type { ProxyUsageDelta } from "../routes/llm-usage-tap.js";
import { EphemeralE2EService } from "../e2e/service.js";
import { PreviewService } from "../preview/service.js";
import { TIMEOUTS, type Deps } from "./deps.js";
import { DEFAULT_STALLED_TASK_THRESHOLD_MS } from "./workflow/helpers.js";
import { WorkflowContext } from "./workflow/context.js";
import type { WorkflowPeers } from "./workflow/peers.js";
import { TaskReadModelService } from "./workflow/read-model.js";
import { TaskCapacity } from "./workflow/capacity.js";
import { RunLauncher } from "./workflow/run-launcher.js";
import { RunCleanup } from "./workflow/run-cleanup.js";
import { StageFlow } from "./workflow/stage-flow.js";
import { PlanningStageHandler } from "./workflow/stages/planning.js";
import { DevelopmentStageHandler } from "./workflow/stages/development.js";
import { VerifyComponentStageHandler } from "./workflow/stages/verify-component.js";
import { CommandGateStageHandler } from "./workflow/stages/command-gate.js";
import { GitHubChecksStageHandler } from "./workflow/stages/github-checks.js";
import { AgentReviewStageHandler } from "./workflow/stages/agent-review.js";
import { HumanReviewStageHandler } from "./workflow/stages/human-review.js";
import { DeployStageHandler } from "./workflow/stages/deploy.js";
import { HumanReviewService } from "./workflow/human-review.js";
import { LiveSteeringService } from "./workflow/live-steering.js";
import { WorkerCallbackHandler } from "./workflow/worker-callbacks.js";
import { TaskLifecycleService } from "./workflow/task-lifecycle.js";
import { RunReconciler } from "./workflow/run-reconciler.js";

export { FORBIDDEN_WORKER_SECRET_NAMES, extractProviderSecretNames };
export { buildPreviewResolvedSecrets, buildWorkerResolvedSecrets, nextRetryBranchName } from "./workflow/helpers.js";

export interface WorkflowServiceOptions {
  reconcileGraceMs?: number;
  maxGlobalConcurrentTasks?: number;
  controlPlanePublicUrl?: string;
  sandboxManagerEnabled?: boolean;
  sandboxManagerMode?: "persistent" | "oneshot";
  sandboxIdleTimeoutSec?: number;
  /** How long a RUNNING Task may have nothing driving it before the reconciler fails it as stalled. */
  stalledTaskThresholdMs?: number;
  /**
   * Collaborators the workflow drives. Each defaults to the instance `WorkflowService` has always built
   * from `deps` and the options above; pass one to substitute it (e.g. in tests).
   */
  sandboxManager?: TaskSandboxManager;
  preview?: PreviewService;
  e2e?: EphemeralE2EService;
}

/**
 * Facade over the pipeline engine. Public methods keep their historical names and signatures and delegate
 * to the collaborators under `./workflow/` (read model, lifecycle, human review, live steering, worker
 * callbacks, reconciler and the per-stage `StageHandler`s), which share one `WorkflowContext`.
 */
export class WorkflowService {
  readonly deps: Deps;
  readonly sandboxManager: TaskSandboxManager;
  readonly preview: PreviewService;
  readonly e2e: EphemeralE2EService;
  private readonly ctx: WorkflowContext;
  private readonly peers: WorkflowPeers;

  constructor(deps: Deps, options: WorkflowServiceOptions = {}) {
    this.deps = deps;
    const reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? TIMEOUTS.RECONCILE_GRACE_MS;
    const controlPlanePublicUrl = (options.controlPlanePublicUrl ?? deps.settings.controlPlaneUrl).replace(/\/+$/, "");
    this.sandboxManager =
      options.sandboxManager ??
      new TaskSandboxManager(
        {
          dbScope: deps.dbScope,
          executionPlane: deps.executionPlane,
          bus: deps.bus,
          registry: deps.registry,
          runTokenSecret: deps.runTokenSecret,
          workerControlPlaneUrl: deps.workerControlPlaneUrl,
          getRunSpec: async (runId) =>
            (await this.getRunSpec(runId)) ?? (await this.preview.getRunSpecForPreview(runId)),
        },
        {
          enabled: options.sandboxManagerEnabled,
          mode: options.sandboxManagerMode ?? deps.settings.sandbox.mode,
          idleTimeoutSec: options.sandboxIdleTimeoutSec ?? deps.settings.sandbox.idleTimeoutSec,
          reconcileGraceMs,
        },
      );
    this.preview =
      options.preview ??
      new PreviewService(deps, {
        controlPlanePublicUrl,
        reconcileGraceMs,
        sandboxManager: this.sandboxManager,
      });
    this.e2e =
      options.e2e ??
      new EphemeralE2EService(deps, {
        controlPlanePublicUrl,
        reconcileGraceMs,
      });
    const ctx = new WorkflowContext({
      deps,
      sandboxManager: this.sandboxManager,
      preview: this.preview,
      e2e: this.e2e,
      reconcileGraceMs,
      maxGlobalConcurrentTasks: options.maxGlobalConcurrentTasks ?? deps.settings.workflow.maxGlobalConcurrentTasks,
      controlPlanePublicUrl,
      stalledTaskThresholdMs: options.stalledTaskThresholdMs ?? DEFAULT_STALLED_TASK_THRESHOLD_MS,
      resolvePeers: () => this.peers,
    });
    this.ctx = ctx;
    const readModel = new TaskReadModelService(ctx);
    const capacity = new TaskCapacity(ctx);
    const launcher = new RunLauncher(ctx);
    const cleanup = new RunCleanup(ctx);
    const flow = new StageFlow(ctx);
    const planningStage = new PlanningStageHandler(ctx);
    const developmentStage = new DevelopmentStageHandler(ctx);
    const verifyComponentStage = new VerifyComponentStageHandler(ctx);
    const commandGateStage = new CommandGateStageHandler(ctx);
    const githubChecksStage = new GitHubChecksStageHandler(ctx);
    const agentReviewStage = new AgentReviewStageHandler(ctx);
    const humanReviewStage = new HumanReviewStageHandler(ctx);
    const deployStage = new DeployStageHandler(ctx);
    const humanReview = new HumanReviewService(ctx);
    const steering = new LiveSteeringService(ctx);
    const callbacks = new WorkerCallbackHandler(ctx);
    const lifecycle = new TaskLifecycleService(ctx);
    const reconciler = new RunReconciler(ctx);
    this.peers = {
      readModel,
      capacity,
      launcher,
      cleanup,
      flow,
      githubChecksStage,
      agentReviewStage,
      deployStage,
      humanReview,
      steering,
      callbacks,
      lifecycle,
      reconciler,
      stageHandlers: {
        PLANNING: planningStage,
        DEVELOPMENT: developmentStage,
        VERIFY_COMPONENT: verifyComponentStage,
        COMMAND_GATE: commandGateStage,
        GITHUB_CHECKS: githubChecksStage,
        AGENT_REVIEW: agentReviewStage,
        HUMAN_REVIEW: humanReviewStage,
        DEPLOY: deployStage,
      },
    };
  }

  dropTaskState(taskId: string): void {
    this.ctx.dropTaskState(taskId);
  }

  getRunSpec(runId: string): Promise<RunSpec | null> {
    return this.peers.launcher.getRunSpec(runId);
  }

  getSecretsForRun(orgId: string, projectId: string, _runId: string): Promise<readonly string[]> {
    return this.peers.callbacks.getSecretsForRun(orgId, projectId, _runId);
  }

  onWorkerLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    return this.peers.callbacks.onWorkerLogs(runId, batch);
  }

  onWorkerChat(runId: string, batch: WorkerChatBatch): Promise<void> {
    return this.peers.callbacks.onWorkerChat(runId, batch);
  }

  recordArtifact(input: RecordArtifactInput): Promise<void> {
    return this.peers.callbacks.recordArtifact(input);
  }

  onWorkerComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    return this.peers.callbacks.onWorkerComplete(runId, payload);
  }

  dispatchStage(task: TaskRow, providedRuntime?: ProjectRuntime, providedConfig?: ProjectConfigV3): Promise<void> {
    return this.peers.flow.dispatchStage(task, providedRuntime, providedConfig);
  }

  createTask(orgId: string, input: CreateTaskInput): Promise<TaskRow> {
    return this.peers.lifecycle.createTask(orgId, input);
  }

  activeTasks(orgId: string, projectId?: string): Promise<TaskRow[]> {
    return this.peers.lifecycle.activeTasks(orgId, projectId);
  }

  orgActiveTaskCount(orgId: string): Promise<number> {
    return this.peers.lifecycle.orgActiveTaskCount(orgId);
  }

  start(orgId: string, taskId: string): Promise<TaskRow> {
    return this.peers.lifecycle.start(orgId, taskId);
  }

  retry(orgId: string, taskId: string): Promise<TaskRow> {
    return this.peers.lifecycle.retry(orgId, taskId);
  }

  /**
   * Retry with a fresh branch: generates `-r2` / `-r3` avoiding collision,
   * clears PR refs, resets to the DEVELOPMENT stage (`stageVisit + 1`), and dispatches DEVELOPMENT.
   */
  retryWithNewBranch(orgId: string, taskId: string): Promise<TaskRow> {
    return this.peers.lifecycle.retryWithNewBranch(orgId, taskId);
  }

  sendBackToDevelopment(orgId: string, taskId: string): Promise<TaskRow> {
    return this.peers.lifecycle.sendBackToDevelopment(orgId, taskId);
  }

  pauseTask(orgId: string, taskId: string, input: PauseTaskInput = {}): Promise<TaskRow> {
    return this.peers.steering.pauseTask(orgId, taskId, input);
  }

  resumeTask(orgId: string, taskId: string, input: ResumeTaskInput = {}): Promise<TaskRow> {
    return this.peers.steering.resumeTask(orgId, taskId, input);
  }

  steerTask(orgId: string, taskId: string, input: SteerTaskInput): Promise<TaskRow> {
    return this.peers.steering.steerTask(orgId, taskId, input);
  }

  getWorkerControl(runId: string): Promise<WorkerControlResponse | null> {
    return this.peers.steering.getWorkerControl(runId);
  }

  handleWorkerState(runId: string, report: WorkerStateReport): Promise<void> {
    return this.peers.steering.handleWorkerState(runId, report);
  }

  recordProxyUsage(runId: string, delta: ProxyUsageDelta): Promise<void> {
    return this.peers.callbacks.recordProxyUsage(runId, delta);
  }

  stop(orgId: string, taskId: string): Promise<TaskRow> {
    return this.peers.lifecycle.stop(orgId, taskId);
  }

  flushPendingStopsForTask(taskId: string): Promise<void> {
    return this.peers.cleanup.flushPendingStopsForTask(taskId);
  }

  flushAllPendingStops(): Promise<void> {
    return this.peers.cleanup.flushAllPendingStops();
  }

  deleteTask(orgId: string, taskId: string, input: DeleteTaskInput): Promise<DeleteTaskResult> {
    return this.peers.lifecycle.deleteTask(orgId, taskId, input);
  }

  answerQuestion(orgId: string, taskId: string, questionId: string, answer: string): Promise<TaskRow> {
    return this.peers.humanReview.answerQuestion(orgId, taskId, questionId, answer);
  }

  humanReviewAction(orgId: string, taskId: string, input: HumanReviewInput): Promise<TaskRow> {
    return this.peers.humanReview.humanReviewAction(orgId, taskId, input);
  }

  decideApproval(orgId: string, taskId: string, approvalId: string, input: HumanReviewInput): Promise<TaskRow> {
    return this.peers.humanReview.decideApproval(orgId, taskId, approvalId, input);
  }

  decideReview(orgId: string, taskId: string, reviewId: string, input: DecideReviewInput): Promise<TaskRow> {
    return this.peers.humanReview.decideReview(orgId, taskId, reviewId, input);
  }

  updateReview(orgId: string, taskId: string, reviewId: string, input: UpdateReviewInput): Promise<TaskRow> {
    return this.peers.humanReview.updateReview(orgId, taskId, reviewId, input);
  }

  sendReviewBackToDeveloper(
    orgId: string,
    taskId: string,
    reviewId: string,
    input: SendReviewBackInput,
  ): Promise<TaskRow> {
    return this.peers.humanReview.sendReviewBackToDeveloper(orgId, taskId, reviewId, input);
  }

  /**
   * Board list. Every Task that is still in play is returned; finished history (DONE) is capped at the
   * `MAX_BOARD_TERMINAL_TASKS` most recently updated, so the response and its lookups stay bounded as
   * a project accumulates completed Tasks. The response shape is unchanged.
   */
  listTasks(orgId: string, projectIdOrSlug?: string): Promise<BoardTask[]> {
    return this.peers.readModel.listTasks(orgId, projectIdOrSlug);
  }

  boardTask(orgId: string, taskId: string): Promise<BoardTask> {
    return this.peers.readModel.boardTask(orgId, taskId);
  }

  taskDetail(orgId: string, taskId: string): Promise<TaskDetail> {
    return this.peers.readModel.taskDetail(orgId, taskId);
  }

  recover(): Promise<void> {
    return this.peers.reconciler.recover();
  }

  pollDeployments(): Promise<void> {
    return this.peers.reconciler.pollDeployments();
  }

  pollGitHubChecks(): Promise<void> {
    return this.peers.reconciler.pollGitHubChecks();
  }

  reconcileActiveRuns(): Promise<void> {
    return this.peers.reconciler.reconcileActiveRuns();
  }

  /**
   * Repair of last resort for Tasks that are RUNNING with nothing driving them (a step threw or the
   * process died between a committed transition and the next dispatch). A Task is failed as stalled
   * only when, under its advisory lock, it has been RUNNING and untouched for the whole threshold and
   * has no active run, no pending approval or question, no in-flight deployment, and no run that
   * finished within the threshold. FAILED is retryable, so Retry resumes the stage.
   * Returns the ids of the Tasks it failed.
   */
  failStalledTasks(nowMs: number = Date.now()): Promise<string[]> {
    return this.peers.reconciler.failStalledTasks(nowMs);
  }

  reconcileSandboxes(): Promise<void> {
    return this.peers.reconciler.reconcileSandboxes();
  }
}

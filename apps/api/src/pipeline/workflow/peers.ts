import type { TaskReadModelService } from "./read-model.js";
import type { TaskCapacity } from "./capacity.js";
import type { RunLauncher } from "./run-launcher.js";
import type { RunCleanup } from "./run-cleanup.js";
import type { StageFlow } from "./stage-flow.js";
import type { GitHubChecksStageHandler } from "./stages/github-checks.js";
import type { AgentReviewStageHandler } from "./stages/agent-review.js";
import type { DeployStageHandler } from "./stages/deploy.js";
import type { HumanReviewService } from "./human-review.js";
import type { LiveSteeringService } from "./live-steering.js";
import type { WorkerCallbackHandler } from "./worker-callbacks.js";
import type { TaskLifecycleService } from "./task-lifecycle.js";
import type { RunReconciler } from "./run-reconciler.js";
import type { StageHandlerRegistry } from "./stage-handler.js";

/** The workflow collaborators, reachable from each other through `WorkflowContext.peers`. */
export interface WorkflowPeers {
  readonly readModel: TaskReadModelService;
  readonly capacity: TaskCapacity;
  readonly launcher: RunLauncher;
  readonly cleanup: RunCleanup;
  readonly flow: StageFlow;
  readonly githubChecksStage: GitHubChecksStageHandler;
  readonly agentReviewStage: AgentReviewStageHandler;
  readonly deployStage: DeployStageHandler;
  readonly humanReview: HumanReviewService;
  readonly steering: LiveSteeringService;
  readonly callbacks: WorkerCallbackHandler;
  readonly lifecycle: TaskLifecycleService;
  readonly reconciler: RunReconciler;
  readonly stageHandlers: StageHandlerRegistry;
}

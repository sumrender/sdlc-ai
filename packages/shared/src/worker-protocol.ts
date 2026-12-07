import { z } from "zod";
import { CommandSpecSchema, ProjectConfigV3Schema, SlugSchema, VerifyCaptureConfigSchema } from "./config";
import {
  AgentChatItemKindSchema,
  AgentChatRoleSchema,
  AgentChatToolStatusSchema,
  AgentRunCommandDtoSchema,
  AgentSkillDtoSchema,
  AgentSkillKindSchema,
  ArtifactTypeSchema,
  ChatDeliveryModeSchema,
  FindingSchema,
  PlannerOutputSchema,
  ReviewOutputSchema,
  RunControlStateSchema,
  RunKindSchema,
  StageKindSchema,
  TokenUsageSchema,
  WorkerCommandResultSchema,
  type Finding,
  type PlannerOutput,
  type ReviewOutput,
  type StageKind,
  type WorkerCommandResult,
} from "./domain";

export {
  FindingSchema,
  PlannerOutputSchema,
  ReviewOutputSchema,
  WorkerCommandResultSchema,
  type Finding,
  type PlannerOutput,
  type ReviewOutput,
  type WorkerCommandResult,
};

export function stageNeedsRuntimeEnv(stageKind: StageKind): boolean {
  return stageKind !== "PLANNING" && stageKind !== "AGENT_REVIEW";
}

export const RunSpecRepoSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  defaultBranch: z.string().min(1),
  branchName: z.string().min(1).nullable().default(null),
  ref: z.string().min(1).nullable().optional(),
  baseSha: z.string().optional(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
});
export type RunSpecRepo = z.infer<typeof RunSpecRepoSchema>;

export const RunSpecE2eOptionsSchema = z.object({
  componentIds: z.array(SlugSchema).min(1),
  capture: VerifyCaptureConfigSchema,
  grep: z.string().min(1).max(200).nullable().default(null),
  specPaths: z.array(z.string().min(1)).max(20).default([]),
});
export type RunSpecE2eOptions = z.infer<typeof RunSpecE2eOptionsSchema>;

export const RunSpecTaskSchema = z.object({
  title: z.string(),
  description: z.string(),
  plan: z.string().nullable().default(null),
  pendingFeedback: z.string().nullable().default(null),
  pullRequestNumber: z.number().int().nullable().default(null),
  pullRequestUrl: z.string().nullable().default(null),
});
export type RunSpecTask = z.infer<typeof RunSpecTaskSchema>;

const workerHttpUrlSchema = z
  .string()
  .url()
  .refine((val) => {
    try {
      const protocol = new URL(val).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http or https protocol");

export const RunSpecSchema = z
  .object({
    runId: z.string().min(1),
    runKind: RunKindSchema,
    taskId: z.string().min(1),
    projectId: z.string().min(1),
    stageId: z.string().min(1),
    stageKind: StageKindSchema,
    stageVisit: z.number().int().positive(),
    attempt: z.number().int().positive(),
    repo: RunSpecRepoSchema,
    task: RunSpecTaskSchema,
    config: ProjectConfigV3Schema,
    gitProxyUrl: workerHttpUrlSchema,
    llmProxyUrl: workerHttpUrlSchema,
    mcpProxyUrl: workerHttpUrlSchema.optional(),
    artifactUploadUrl: workerHttpUrlSchema,
    logUrl: workerHttpUrlSchema,
    chatUrl: workerHttpUrlSchema.optional(),
    completeUrl: workerHttpUrlSchema,
    controlUrl: workerHttpUrlSchema.optional(),
    stateUrl: workerHttpUrlSchema.optional(),
    previewReadyUrl: workerHttpUrlSchema.optional(),
    agentPrompt: z.string().nullable().default(null),
    /**
     * MUST only contain non-GitHub, non-LLM runtime/app secrets referenced by
     * `env`, `envFiles`, or `sidecars`. GitHub tokens stay on the control-plane
     * git proxy and LLM API keys stay on the control-plane LLM proxy.
     */
    resolvedSecrets: z.record(z.string()).default({}),
    componentIds: z.array(SlugSchema).default([]),
    commandGateCommands: z.array(CommandSpecSchema).default([]),
    verifyComponentId: SlugSchema.nullable().default(null),
    e2eOptions: RunSpecE2eOptionsSchema.optional(),
    reviewerId: SlugSchema.nullable().default(null),
    model: z.string().nullable().default(null),
    timeoutSec: z.number().int().positive().optional(),
  })
  .superRefine((spec, ctx) => {
    const hasPrompt = Boolean(spec.agentPrompt && spec.agentPrompt.trim().length > 0);
    const hasBranch = Boolean(spec.repo.branchName && spec.repo.branchName.trim().length > 0);

    if (spec.runKind === "PREVIEW") {
      if (!hasBranch) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PREVIEW run requires repo.branchName",
          path: ["repo", "branchName"],
        });
      }
      if (!spec.config.preview) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PREVIEW run requires config.preview",
          path: ["config", "preview"],
        });
      }
      if (!spec.previewReadyUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PREVIEW run requires previewReadyUrl",
          path: ["previewReadyUrl"],
        });
      }
      return;
    }

    if (spec.runKind === "STANDALONE_E2E") {
      if (!spec.e2eOptions) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "STANDALONE_E2E run requires e2eOptions",
          path: ["e2eOptions"],
        });
      } else {
        spec.e2eOptions.componentIds.forEach((compId, idx) => {
          const comp = spec.config.components.find((c) => c.id === compId);
          if (!comp) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `e2eOptions.componentIds[${idx}] "${compId}" does not exist in config.components`,
              path: ["e2eOptions", "componentIds", idx],
            });
          } else if (!comp.verify) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Component "${compId}" has no verify config`,
              path: ["e2eOptions", "componentIds", idx],
            });
          }
        });
      }
      const hasTarget =
        Boolean(spec.repo.ref && spec.repo.ref.trim().length > 0) ||
        hasBranch ||
        Boolean(spec.repo.headSha && spec.repo.headSha.trim().length > 0);
      if (!hasTarget) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "STANDALONE_E2E run requires repo.ref, repo.branchName, or repo.headSha",
          path: ["repo", "ref"],
        });
      }
      return;
    }

    switch (spec.stageKind) {
      case "PLANNING":
        if (spec.runKind !== "PLANNER") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `PLANNING stage requires runKind "PLANNER" (got "${spec.runKind}")`,
            path: ["runKind"],
          });
        }
        if (!hasPrompt) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "PLANNING run requires non-empty agentPrompt",
            path: ["agentPrompt"],
          });
        }
        break;
      case "DEVELOPMENT":
        if (spec.runKind !== "DEVELOPER") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `DEVELOPMENT stage requires runKind "DEVELOPER" (got "${spec.runKind}")`,
            path: ["runKind"],
          });
        }
        if (!hasPrompt) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "DEVELOPMENT run requires non-empty agentPrompt",
            path: ["agentPrompt"],
          });
        }
        if (!hasBranch) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "DEVELOPMENT run requires repo.branchName",
            path: ["repo", "branchName"],
          });
        }
        break;
      case "AGENT_REVIEW":
        if (spec.runKind !== "REVIEWER") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `AGENT_REVIEW stage requires runKind "REVIEWER" (got "${spec.runKind}")`,
            path: ["runKind"],
          });
        }
        if (!hasPrompt) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "AGENT_REVIEW run requires non-empty agentPrompt",
            path: ["agentPrompt"],
          });
        }
        if (!hasBranch) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "AGENT_REVIEW run requires repo.branchName",
            path: ["repo", "branchName"],
          });
        }
        if (!spec.reviewerId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "AGENT_REVIEW run requires reviewerId",
            path: ["reviewerId"],
          });
        } else if (!spec.config.reviewers.some((r) => r.id === spec.reviewerId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `reviewerId "${spec.reviewerId}" does not exist in config.reviewers`,
            path: ["reviewerId"],
          });
        }
        break;
      case "VERIFY_COMPONENT":
        if (spec.runKind !== "VERIFY" && spec.runKind !== "TEST_WRITER") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `VERIFY_COMPONENT stage requires runKind "VERIFY" or "TEST_WRITER" (got "${spec.runKind}")`,
            path: ["runKind"],
          });
        }
        if (spec.runKind === "TEST_WRITER" && !hasPrompt) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "TEST_WRITER run requires non-empty agentPrompt",
            path: ["agentPrompt"],
          });
        }
        if (!hasBranch) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "VERIFY_COMPONENT run requires repo.branchName",
            path: ["repo", "branchName"],
          });
        }
        if (!spec.verifyComponentId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "VERIFY_COMPONENT run requires verifyComponentId",
            path: ["verifyComponentId"],
          });
        } else {
          const comp = spec.config.components.find((c) => c.id === spec.verifyComponentId);
          if (!comp) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `verifyComponentId "${spec.verifyComponentId}" does not exist in config.components`,
              path: ["verifyComponentId"],
            });
          } else if (!comp.verify) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Component "${spec.verifyComponentId}" has no verify config`,
              path: ["verifyComponentId"],
            });
          }
        }
        break;
      case "COMMAND_GATE":
        if (spec.runKind !== "COMMAND_GATE") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `COMMAND_GATE stage requires runKind "COMMAND_GATE" (got "${spec.runKind}")`,
            path: ["runKind"],
          });
        }
        if (!hasBranch) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "COMMAND_GATE run requires repo.branchName",
            path: ["repo", "branchName"],
          });
        }
        if (spec.commandGateCommands.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "COMMAND_GATE run requires at least one command in commandGateCommands",
            path: ["commandGateCommands"],
          });
        }
        break;
      case "GITHUB_CHECKS":
      case "HUMAN_REVIEW":
      case "DEPLOY":
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stage kind "${spec.stageKind}" does not execute in a sandbox worker`,
          path: ["stageKind"],
        });
        break;
    }
  });
export type RunSpec = z.infer<typeof RunSpecSchema>;

export const WorkerLogStreamSchema = z.enum(["stdout", "stderr", "system"]);
export type WorkerLogStream = z.infer<typeof WorkerLogStreamSchema>;

export const WorkerLogEntrySchema = z.object({
  seq: z.number().int().nonnegative(),
  stream: WorkerLogStreamSchema.default("stdout"),
  source: z.string().min(1).optional(),
  line: z.string(),
  at: z.string(),
});
export type WorkerLogEntry = z.infer<typeof WorkerLogEntrySchema>;

export const WorkerLogBatchSchema = z.object({
  runId: z.string().min(1),
  entries: z.array(WorkerLogEntrySchema).min(1),
});
export type WorkerLogBatch = z.infer<typeof WorkerLogBatchSchema>;

export const WorkerChatEventInputSchema = z.object({
  seq: z.number().int().nonnegative(),
  itemKey: z.string().min(1).max(200).nullable().optional(),
  kind: AgentChatItemKindSchema,
  role: AgentChatRoleSchema.default("assistant"),
  text: z.string().default(""),
  toolName: z.string().nullable().optional(),
  toolStatus: AgentChatToolStatusSchema.nullable().optional(),
  toolInput: z.record(z.unknown()).nullable().optional(),
  toolOutput: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  delivery: ChatDeliveryModeSchema.nullable().optional(),
  skillName: z.string().nullable().optional(),
  at: z.string(),
});
export type WorkerChatEventInput = z.infer<typeof WorkerChatEventInputSchema>;

export const WorkerChatBatchSchema = z.object({
  runId: z.string().min(1),
  events: z.array(WorkerChatEventInputSchema).min(1),
});
export type WorkerChatBatch = z.infer<typeof WorkerChatBatchSchema>;

export const WorkerTestSummarySchema = z.object({
  passed: z.number().int().nonnegative().nullable().default(null),
  failed: z.number().int().nonnegative().nullable().default(null),
  skipped: z.number().int().nonnegative().nullable().default(null),
  summaryMarkdown: z.string().nullable().default(null),
  coverageChecked: z.boolean().default(false),
  generatedSpecPath: z.string().nullable().default(null),
});
export type WorkerTestSummary = z.infer<typeof WorkerTestSummarySchema>;

export const WorkerUploadedArtifactSchema = z.object({
  type: ArtifactTypeSchema,
  name: z.string().min(1),
  storageKey: z.string().min(1),
  contentType: z.string().min(1).default("application/octet-stream"),
  sizeBytes: z.number().int().nonnegative().nullable().default(null),
});
export type WorkerUploadedArtifact = z.infer<typeof WorkerUploadedArtifactSchema>;

export const WorkerCompletionStatusSchema = z.enum(["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"]);
export type WorkerCompletionStatus = z.infer<typeof WorkerCompletionStatusSchema>;

export const WorkerCompletePayloadSchema = z.object({
  runId: z.string().min(1),
  status: WorkerCompletionStatusSchema,
  exitCode: z.number().int().nullable().default(null),
  error: z.string().nullable().default(null),
  opencodeSessionId: z.string().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  planner: PlannerOutputSchema.nullable().default(null),
  review: ReviewOutputSchema.nullable().default(null),
  testSummary: WorkerTestSummarySchema.nullable().default(null),
  commandResults: z.array(WorkerCommandResultSchema).default([]),
  commitSha: z.string().nullable().default(null),
  changedFiles: z.array(z.string()).default([]),
  artifacts: z.array(WorkerUploadedArtifactSchema).default([]),
  usage: TokenUsageSchema.nullable().default(null),
});
export type WorkerCompletePayload = z.infer<typeof WorkerCompletePayloadSchema>;

export const WorkerControlResponseSchema = z.object({
  controlState: RunControlStateSchema,
  commands: z.array(AgentRunCommandDtoSchema).default([]),
  maxIdlePauseMs: z.number().int().positive().optional(),
});
export type WorkerControlResponse = z.infer<typeof WorkerControlResponseSchema>;

export const WorkerReportedStateSchema = z.enum(["RUNNING", "PAUSED"]);
export type WorkerReportedState = z.infer<typeof WorkerReportedStateSchema>;

export const WorkerStateReportSchema = z.object({
  runId: z.string().min(1),
  state: WorkerReportedStateSchema,
  opencodeSessionId: z.string().nullable().optional(),
  ackedCommandIds: z.array(z.string().min(1)).default([]),
  appliedCommandIds: z.array(z.string().min(1)).default([]),
  totalPausedMs: z.number().int().nonnegative().optional(),
  usage: TokenUsageSchema.nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});
export type WorkerStateReport = z.infer<typeof WorkerStateReportSchema>;

// ---- Task-scoped persistent sandbox protocol --------------------------------

export const SandboxBootstrapSpecSchema = z.object({
  sandboxId: z.string().min(1),
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  repo: RunSpecRepoSchema,
  config: ProjectConfigV3Schema,
  sidecarSecrets: z.record(z.string()).default({}),
  gitProxyUrl: workerHttpUrlSchema,
  llmProxyUrl: workerHttpUrlSchema,
  mcpProxyUrl: workerHttpUrlSchema.optional(),
  streamUrl: workerHttpUrlSchema,
  readyUrl: workerHttpUrlSchema,
  heartbeatUrl: workerHttpUrlSchema,
  tokenRefreshUrl: workerHttpUrlSchema,
  runTokenRefreshUrlTemplate: z.string().min(1),
  idleTimeoutSec: z.number().int().positive(),
});
export type SandboxBootstrapSpec = z.infer<typeof SandboxBootstrapSpecSchema>;

export const SandboxReadyPayloadSchema = z.object({
  sandboxId: z.string().min(1),
  workspaceHeadSha: z.string().nullable().optional(),
  setupComponentIds: z.array(z.string()).default([]),
  availableSkills: z.array(AgentSkillDtoSchema).default([]),
});
export type SandboxReadyPayload = z.infer<typeof SandboxReadyPayloadSchema>;

export const SandboxHeartbeatPayloadSchema = z.object({
  sandboxId: z.string().min(1),
  activeRunIds: z.array(z.string().min(1)).default([]),
  workspaceHeadSha: z.string().nullable().optional(),
  setupComponentIds: z.array(z.string()).default([]),
});
export type SandboxHeartbeatPayload = z.infer<typeof SandboxHeartbeatPayloadSchema>;

export const SandboxRunControlKindSchema = z.enum([
  "PAUSE",
  "RESUME",
  "STEER",
  "PAUSE_AND_STEER",
  "CANCEL",
]);
export type SandboxRunControlKind = z.infer<typeof SandboxRunControlKindSchema>;

export const SandboxCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("START_RUN"),
    runId: z.string().min(1),
    runSpecUrl: workerHttpUrlSchema,
    runToken: z.string().min(1),
  }),
  z.object({
    type: z.literal("RUN_CONTROL"),
    runId: z.string().min(1),
    commandId: z.string().min(1).optional(),
    kind: SandboxRunControlKindSchema,
    message: z.string().nullable().optional(),
    delivery: ChatDeliveryModeSchema.nullable().optional(),
    skillName: z.string().nullable().optional(),
    skillKind: AgentSkillKindSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal("SHUTDOWN"),
    reason: z.string().min(1),
    saveHandoff: z.boolean().default(true),
  }),
]);
export type SandboxCommand = z.infer<typeof SandboxCommandSchema>;

export const SandboxTokenRefreshResponseSchema = z.object({
  token: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type SandboxTokenRefreshResponse = z.infer<typeof SandboxTokenRefreshResponseSchema>;

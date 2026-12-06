import { runAgentReviewStage } from "./agent-review.js";
import { runCommandGateStage } from "./command-gate.js";
import type { StageContext, StageOutcome } from "./common.js";
import { runDevelopmentStage } from "./development.js";
import { runPlanningStage } from "./planning.js";
import { runPreviewStage } from "./preview.js";
import { runStandaloneE2eStage } from "./standalone-e2e.js";
import { runTestWriterStage } from "./test-writer.js";
import { runVerifyComponentStage } from "./verify-component.js";

export async function executeStage(ctx: StageContext): Promise<StageOutcome> {
  const { spec } = ctx;
  if (spec.runKind === "PREVIEW") {
    return runPreviewStage(ctx);
  }
  if (spec.runKind === "STANDALONE_E2E") {
    return runStandaloneE2eStage(ctx);
  }
  switch (spec.stageKind) {
    case "PLANNING":
      return runPlanningStage(ctx);
    case "DEVELOPMENT":
      return runDevelopmentStage(ctx);
    case "VERIFY_COMPONENT":
      if (spec.runKind === "TEST_WRITER") {
        return runTestWriterStage(ctx);
      }
      return runVerifyComponentStage(ctx);
    case "COMMAND_GATE":
      return runCommandGateStage(ctx);
    case "AGENT_REVIEW":
      return runAgentReviewStage(ctx);
    case "GITHUB_CHECKS":
    case "HUMAN_REVIEW":
    case "DEPLOY":
      return {
        status: "FAILED",
        exitCode: 1,
        error: `Stage kind "${spec.stageKind}" does not execute in worker-agent`,
      };
  }
}

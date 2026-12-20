import { z } from "zod";
import {
  AnswerQuestionSchema,
  DecideReviewSchema,
  FindingSchema,
  HumanReviewDecisionSchema,
  SendReviewBackSchema,
  VerdictSchema,
} from "@sdlc-ai/shared";
import { requireTask } from "../../pipeline/tasks.js";
import { buildTaskLinks } from "../links.js";
import { assertMcpRole, assertProjectAccess } from "../tokens.js";
import { runMcpTool, type McpToolContext } from "./shared.js";

export function registerReviewTools({ server, auth, opts }: McpToolContext): void {
  const { deps, workflow, controlPlaneUrl } = opts;

  server.registerTool(
    "answer_task_question",
    {
      title: "Answer Task Question",
      description: "Submit an explicit answer to a pending clarifying question by questionId.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        questionId: z.string().min(1).describe("Pending question UUID."),
        answer: z.string().trim().min(1).max(4_000).describe("Answer text."),
      },
    },
    async ({ taskId, questionId, answer }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const parsed = AnswerQuestionSchema.parse({ answer });
        await workflow.answerQuestion(auth.orgId, existing.id, questionId, parsed.answer);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "decide_review",
    {
      title: "Decide Review",
      description: "Accept or reject an agent review finding record on a task.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        decision: HumanReviewDecisionSchema.describe("ACCEPTED or REJECTED."),
        comment: z.string().trim().max(4_000).optional().describe("Explanation (required when REJECTED)."),
      },
    },
    async ({ taskId, reviewId, decision, comment }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = DecideReviewSchema.parse({ decision, comment: comment ?? "" });
        await workflow.decideReview(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "update_review",
    {
      title: "Update Review",
      description: "Edit a review's verdict and/or findings list.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        verdict: VerdictSchema.optional().describe("Updated verdict (PASS or REJECT)."),
        findings: z.array(FindingSchema).max(100).optional().describe("Updated findings array."),
      },
    },
    async ({ taskId, reviewId, verdict, findings }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = z
          .object({
            verdict: VerdictSchema.optional(),
            findings: z.array(FindingSchema).max(100).optional(),
          })
          .refine((v) => v.verdict !== undefined || v.findings !== undefined, {
            message: "verdict or findings is required",
          })
          .parse({ verdict, findings });
        await workflow.updateReview(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );

  server.registerTool(
    "send_review_back",
    {
      title: "Send Review Back",
      description: "Send a task back to the developer agent from HUMAN REVIEW based on a specific review.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task UUID."),
        reviewId: z.string().min(1).describe("Review UUID."),
        comment: z.string().trim().max(10_000).optional().describe("Additional instructions for the developer agent."),
        verdict: VerdictSchema.optional().describe("Optional overridden review verdict."),
        findings: z.array(FindingSchema).max(100).optional().describe("Optional updated findings list."),
      },
    },
    async ({ taskId, reviewId, comment, verdict, findings }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireTask(auth.orgId, taskId, tx, deps.bus));
        assertProjectAccess(auth, existing.projectId);
        const input = SendReviewBackSchema.parse({ comment: comment ?? "", verdict, findings });
        await workflow.sendReviewBackToDeveloper(auth.orgId, existing.id, reviewId, input);
        const task = await workflow.boardTask(auth.orgId, existing.id);
        return {
          task,
          links: buildTaskLinks(controlPlaneUrl, existing.id),
        };
      }),
  );
}

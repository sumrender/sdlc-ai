import { z } from "zod";
import {
  SlugSchema,
  StartE2eRunSchema,
  VerifyCaptureModeSchema,
  type E2eRunDetailDto,
} from "@sdlc-ai/shared";
import { requireProject } from "../../pipeline/tasks.js";
import { normalizeBaseUrl } from "../links.js";
import { assertMcpRole, assertProjectAccess } from "../tokens.js";
import { runMcpTool, type McpToolContext } from "./shared.js";

export function registerE2eTools({ server, auth, opts }: McpToolContext): void {
  const { deps, workflow, controlPlaneUrl } = opts;

  server.registerTool(
    "run_ephemeral_e2e",
    {
      title: "Run Ephemeral E2E",
      description:
        "Launch an isolated on-demand full-stack + sidecar E2E environment for a ProjectConfigV3 verify suite without creating a coding task (non-blocking; returns immediately while the sandbox runs and tears down cleanly when finished).",
      inputSchema: {
        projectId: z.string().min(1).describe("Project UUID or slug."),
        ref: z.string().trim().min(1).max(255).optional().describe("Git branch or tag to test (defaults to project defaultBranch)."),
        commitSha: z.string().trim().regex(/^[0-9a-f]{40}$/i).optional().describe("Optional 40-char commit SHA to check out."),
        pullRequestNumber: z.number().int().positive().optional().describe("Optional GitHub PR number to test and/or comment on."),
        componentId: SlugSchema.optional().describe("Optional single verifiable component ID (runs all verifiable components sequentially if omitted)."),
        componentIds: z.array(SlugSchema).min(1).max(20).optional().describe("Optional list of verifiable component IDs."),
        grep: z.string().trim().min(1).max(200).optional().describe("Optional Playwright --grep filter."),
        specPaths: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe("Optional repo-relative spec paths to run."),
        capture: z
          .object({
            video: VerifyCaptureModeSchema.optional().describe("Video capture mode: off, retain-on-failure, or on."),
            trace: VerifyCaptureModeSchema.optional().describe("Playwright trace capture mode: off, retain-on-failure, or on."),
            htmlReport: z.boolean().optional().describe("Generate and persist Playwright HTML report (default true)."),
          })
          .optional()
          .describe("Capture settings for video, trace, and HTML report."),
        postPrComment: z.boolean().optional().describe("Post/update a PR comment with E2E summary and artifact links (requires pullRequestNumber)."),
        timeoutSec: z.number().int().min(60).max(7200).optional().describe("Execution timeout in seconds (60..7200, default 1800)."),
      },
    },
    async (args) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const project = await deps.dbScope.forOrg(auth.orgId).query((tx) => requireProject(auth.orgId, args.projectId, tx));
        assertProjectAccess(auth, project.id);
        const parsed = StartE2eRunSchema.parse({
          ref: args.ref,
          commitSha: args.commitSha,
          pullRequestNumber: args.pullRequestNumber,
          componentId: args.componentId,
          componentIds: args.componentIds,
          grep: args.grep,
          specPaths: args.specPaths,
          capture: args.capture,
          postPrComment: args.postPrComment,
          timeoutSec: args.timeoutSec,
        });
        const run = await workflow.e2e.startRun(auth.orgId, project.id, parsed, "mcp");
        return {
          run,
          uiUrl: run.uiUrl,
          note: "Ephemeral E2E environment is booting asynchronously. Poll get_ephemeral_e2e_status or call tail_ephemeral_e2e_logs to follow progress.",
        };
      }),
  );

  server.registerTool(
    "get_ephemeral_e2e_status",
    {
      title: "Get Ephemeral E2E Status",
      description:
        "Inspect a standalone ephemeral E2E run's status, test counts, command results, HTML report URL, and captured video/trace/log artifacts.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
      },
    },
    async ({ e2eRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const run: E2eRunDetailDto = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, run.projectId);
        const base = normalizeBaseUrl(controlPlaneUrl);
        const artifacts = run.artifacts.map((a) => ({
          ...a,
          contentUrl: `${base}/api/e2e-runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(a.id)}/content`,
        }));
        const nextActionHint =
          run.status === "QUEUED" || run.status === "RUNNING"
            ? "Run is still executing. Poll get_ephemeral_e2e_status or call tail_ephemeral_e2e_logs, or cancel_ephemeral_e2e to abort."
            : run.status === "COMPLETED"
              ? `E2E suite PASSED.${run.reportUrl ? ` HTML report: ${run.reportUrl}` : ""}`
              : `E2E run finished with status ${run.status}${run.error ? `: ${run.error}` : ""}.`;
        return {
          run: { ...run, artifacts },
          nextActionHint,
        };
      }),
  );

  server.registerTool(
    "tail_ephemeral_e2e_logs",
    {
      title: "Tail Ephemeral E2E Logs",
      description: "Return redacted trailing log lines from a live or completed standalone ephemeral E2E run.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
        lines: z.number().int().min(1).max(1000).optional().describe("Number of trailing lines to return (default 100, max 1000)."),
      },
    },
    async ({ e2eRunId, lines }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "read");
        const run = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, run.projectId);
        const snapshot = await workflow.e2e.getLogsSnapshot(auth.orgId, run.id, lines ?? 100);
        return {
          e2eRunId: run.id,
          status: snapshot.status,
          totalReturned: snapshot.lines.length,
          lines: snapshot.lines,
        };
      }),
  );

  server.registerTool(
    "cancel_ephemeral_e2e",
    {
      title: "Cancel Ephemeral E2E",
      description: "Cancel a running standalone ephemeral E2E run and tear down its sandbox and sidecars.",
      inputSchema: {
        e2eRunId: z.string().min(1).describe("Standalone E2E run UUID."),
      },
    },
    async ({ e2eRunId }) =>
      runMcpTool(async () => {
        assertMcpRole(auth, "write");
        const existing = await workflow.e2e.getRun(auth.orgId, e2eRunId);
        assertProjectAccess(auth, existing.projectId);
        const run = await workflow.e2e.cancelRun(auth.orgId, existing.id, "Cancelled via MCP");
        return { run };
      }),
  );
}

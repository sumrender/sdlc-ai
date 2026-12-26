import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodError } from "zod";
import {
  CONFIG_REFERENCE_EXAMPLE,
  LOCAL_DEPENDENCY_AUDIT_RULES,
  extractSecretRefs,
  type AvailableModelsResponse,
  type ProjectConfigV3,
  type ProjectConfigV3Input,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { HttpError } from "../../errors.js";
import type { Deps } from "../../pipeline/deps.js";
import { listOrgSecretsMeta, listProjectSecretsMeta } from "../../pipeline/tasks.js";
import type { WorkflowService } from "../../pipeline/workflow.js";
import { buildProjectLinks, buildTaskLinks, type TaskLinks } from "../links.js";
import type { AuthenticatedMcpToken, McpTokenStore } from "../tokens.js";

export interface InboundMcpOptions {
  deps: Deps;
  workflow: WorkflowService;
  tokenStore: McpTokenStore;
  controlPlaneUrl: string;
  /** Models available to an org; the composition root binds the platform key so it never reaches the tools. */
  listModels: (query: { orgId: string; projectId?: string; refresh?: boolean }) => Promise<AvailableModelsResponse>;
}

export interface McpToolContext {
  server: McpServer;
  auth: AuthenticatedMcpToken;
  opts: InboundMcpOptions;
}

export const STARTER_PROJECT_CONFIG_V3: ProjectConfigV3Input = {
  version: 3,
  components: [{ id: "app", name: "App" }],
  pipeline: [
    { id: "plan", name: "Plan", kind: "PLANNING" },
    { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
    {
      id: "review",
      name: "Agent Review",
      kind: "AGENT_REVIEW",
      reviewerIds: ["quality"],
      onReject: "reject_to_dev",
    },
    { id: "human", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
  reviewers: [
    {
      id: "quality",
      name: "Quality",
      checklist: ["Check correctness, edge cases, and error handling"],
    },
  ],
};

export const PROJECT_CONFIG_GUIDE = {
  schemaVersion: 3,
  description:
    "ProjectConfigV3 defines how SDLC-AI prepares workspaces, boots backing-service sidecars, runs agents, verifies components, executes stage pipelines, deploys, and runs ephemeral feature previews.",
  notes:
    "Never pass secrets (LLM keys, MCP tokens, deploy credentials) in ProjectConfigV3 or MCP tool calls. Reference secrets as ${{ secrets.SECRET_NAME }} and ask a human to add them in Project Settings.",
  localDependencyAuditChecklist: LOCAL_DEPENDENCY_AUDIT_RULES,
  fieldGuide: {
    version: "Must be literal 3.",
    vcs: "{ provider: 'github', createIssueOnTask?: boolean, branchTemplate?: string (must contain '{{id}}') }",
    runtime:
      "{ image?, toolchains?: Record<string, string>, requireBins?: string[], resources?: { cpu: 1..16, memoryMb: 512..65536 }, env?: Record<string, string>, globalSetup?: CommandSpec[], sidecars?: Array<{ name: slug, image: string, ports: number[], env?: Record<string, string>, command?: string[], readyCmd?: string, readyTimeoutSec?: number }> }. Sidecars share 127.0.0.1 loopback and resolve by sidecar `name` (e.g. `postgres`); omit `pg_isready` from `readyCmd` because TCP ports are probed automatically.",
    agent:
      "{ harness: 'opencode', models?: { developer, fast }, providers?: Record<string, { baseUrl?, apiKeySecret? }>, mcpServers?: McpServerConfig[], timeoutMin?: { planning, development, review, testWriter } }",
    components:
      "Non-empty array of { id, name, dir? ('.' or subdir), paths?: string[], testPaths?: string[], dependsOn?: string[], setup?: CommandSpec[], checks?: CommandSpec[], unitTests?: CommandSpec[], envFiles?: Array<{ path, content }>, integrations?: Array<{ name, notes }>, verify?: { runner: 'playwright' | 'generic', prepare?: CommandSpec[], processes?: ProcessSpec[], tests: CommandSpec[], artifactsDir?, coverage?, capture?, includeDependencySetup?, setupComponents? } }",
    commandSpec:
      "{ name: string, command: string, cwd?: string, env?: Record<string, string>, timeoutSec?: number, optional?: boolean, allowDirtyWorktree?: boolean }",
    processSpec:
      "{ name: string, command: string, cwd?: string, env?: Record<string, string>, readyUrl?: string (http/https), readyCmd?: string, readyTimeoutSec?: number } (must provide readyUrl or readyCmd)",
    reviewers:
      "Array of { id, name, preset?: 'frontend' | 'backend' | 'security' | 'general', checklist: string[], appliesTo?: 'all' | string[] }",
    pipeline:
      "Ordered stage array; kinds: PLANNING, DEVELOPMENT, VERIFY_COMPONENT, COMMAND_GATE, GITHUB_CHECKS, AGENT_REVIEW, HUMAN_REVIEW, DEPLOY",
    deployTargets:
      "Optional array of { id, name, componentId, provider: 'cloudflare-worker' | 'render' | 'github-actions' | 'http-health', config?: Record<string, string> }",
    preview:
      "Optional { enabled?: boolean, componentId?, setupComponents?, prepare?: CommandSpec[], processes: ProcessSpec[], expose: { port, path?, rewriteHost? }, ttlMinutes?: 5..240, autoStartOnHumanReview?: boolean }",
  },
  starterExample: STARTER_PROJECT_CONFIG_V3,
  fullStackExample: CONFIG_REFERENCE_EXAMPLE,
};

export function projectSettingsUrl(controlPlaneUrl: string, slug: string): string {
  return buildProjectLinks(controlPlaneUrl, slug).settingsUrl;
}

export function taskUiUrl(controlPlaneUrl: string, taskId: string): string {
  return buildTaskLinks(controlPlaneUrl, taskId).taskUrl;
}

export async function computeMissingSecrets(
  deps: Deps,
  orgId: string,
  projectId: string,
  config: ProjectConfigV3,
): Promise<{ secretsMeta: Awaited<ReturnType<typeof listProjectSecretsMeta>>; missingSecrets: string[] }> {
  const [secretsMeta, orgSecretsMeta] = await Promise.all([
    deps.dbScope.forOrg(orgId).query((tx) => listProjectSecretsMeta(orgId, projectId, tx)),
    deps.dbScope.forOrg(orgId).query((tx) => listOrgSecretsMeta(orgId, tx)),
  ]);
  const configured = new Set([
    ...secretsMeta.map((s) => s.name),
    ...orgSecretsMeta.map((s) => s.name),
  ]);
  const referenced = extractSecretRefs(config);
  return {
    secretsMeta,
    missingSecrets: referenced.filter((name) => !configured.has(name)),
  };
}

export function formatToolError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  }
  if (err instanceof HttpError) {
    return err.code ? `[${err.status} ${err.code}] ${err.message}` : `[${err.status}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export type ToolTextResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

export function okJson(payload: unknown): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

export async function runMcpTool(fn: () => Promise<unknown>): Promise<ToolTextResult> {
  try {
    const result = await fn();
    return okJson(result);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: formatToolError(err) }],
    };
  }
}

export function buildNextActionHint(detail: TaskDetail, links: TaskLinks): string {
  const pendingQuestion = detail.questions.find((q) => q.status === "PENDING");
  if (pendingQuestion) {
    return `Task is WAITING on a Planner clarifying question. Call answer_task_question or steer_task with taskId="${detail.id}".`;
  }
  const pendingApproval = detail.approvals.find((a) => a.status === "PENDING");
  if (pendingApproval) {
    return `Task is awaiting human approval (${detail.stageKind}, stage "${pendingApproval.stageId}") at ${links.decisionUrl} (approvals and PR merges must be confirmed in the browser).`;
  }
  if (detail.status === "FAILED") {
    return `Task FAILED${detail.error ? `: ${detail.error}` : ""}. Call retry_task to re-run the failed stage.`;
  }
  if (detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING") {
    return `Task is awaiting human approval at ${links.decisionUrl} (approvals and PR merges must be confirmed in the browser).`;
  }
  if (detail.status === "RUNNING") {
    return `Task is actively RUNNING in stage "${detail.stageId}" (${detail.stageKind}). Poll get_task_status or call steer_task to redirect the active run.`;
  }
  if (detail.status === "READY" && detail.stageKind === "TODO") {
    return `Task is queued in TODO. Call start_task to launch the pipeline.`;
  }
  if (detail.status === "COMPLETED") {
    return `Task is COMPLETED${detail.pullRequestUrl ? ` (PR: ${detail.pullRequestUrl})` : ""}.`;
  }
  return `Task is ${detail.status} in stage "${detail.stageId}" (${detail.stageKind}).`;
}

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

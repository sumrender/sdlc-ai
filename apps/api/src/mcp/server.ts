import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { normalizeBaseUrl } from "./links.js";
import type { AuthenticatedMcpToken } from "./tokens.js";
import { registerE2eTools } from "./tools/e2e.js";
import { registerModelsAndPrompts } from "./tools/models-and-prompts.js";
import { registerPreviewTools } from "./tools/previews.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerReviewTools } from "./tools/reviews.js";
import { extractBearerToken, type InboundMcpOptions, type McpToolContext } from "./tools/shared.js";
import { registerTaskTools } from "./tools/tasks.js";

export { STARTER_PROJECT_CONFIG_V3 } from "./tools/shared.js";
export type { InboundMcpOptions } from "./tools/shared.js";

const MCP_SERVER_INSTRUCTIONS = [
  "SDLC-AI is an autonomous software delivery control plane that executes repository tasks inside isolated container sandboxes with full-stack sidecars (PLANNING -> DEVELOPMENT -> VERIFY_COMPONENT / COMMAND_GATE / GITHUB_CHECKS -> AGENT_REVIEW -> HUMAN_REVIEW -> optional DEPLOY), plus standalone ephemeral E2E runs (`run_ephemeral_e2e`) and live previews (`start_preview` on either a `taskId` or standalone on a `projectId` / `branchName` without starting a task).",
  "MANDATORY ONBOARDING RULE: Before calling `register_project` or `update_project`, ALWAYS call `get_project_config_schema` (or read `sdlc://schemas/project-config-v3`) AND audit the entire repository (`docker-compose*`, `compose.*`, `Dockerfile*`, `.env*`, ORM/migration configs like Prisma/Drizzle/Alembic/TypeORM/EF Core, `package.json`/startup scripts) for ALL local dependencies and backing services.",
  "Never register only frontend/backend components and omit databases, caches, queues, or emulators: declare every required service (PostgreSQL, MySQL, MongoDB, Redis, RabbitMQ, MinIO, etc.) in `runtime.sidecars[]`, wire connection strings into `runtime.env` / `components[].envFiles`, and put DB migration/seed commands in `verify.prepare` / `preview.prepare`. Sidecars share 127.0.0.1 loopback and resolve by sidecar name; never put `pg_isready` in `sidecars[].readyCmd`.",
  "SECURITY & GOVERNANCE BOUNDARY: Secrets (`links.secretsUrl`), GitHub App installation (`links.githubAppUrl`), and HUMAN_REVIEW approvals/PR merges (`links.decisionUrl`) are strictly browser-only. Never ask for or pass raw secrets over MCP; always share the returned browser deep-links. Once GitHub App and secrets are configured, call `start_preview({ projectId })` to verify the setup live without needing to start a task.",
].join("\n\n");

/**
 * Builds a per-request MCP server for one authenticated token. Each domain
 * module registers its own tools/resources/prompts; role and project-scope
 * checks live inside each tool handler.
 */
function createConfiguredMcpServer(auth: AuthenticatedMcpToken, opts: InboundMcpOptions): McpServer {
  const server = new McpServer(
    {
      name: "sdlc-ai-control-plane",
      version: "1.0.0",
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  const ctx: McpToolContext = { server, auth, opts };
  registerModelsAndPrompts(ctx);
  registerProjectTools(ctx);
  registerTaskTools(ctx);
  registerReviewTools(ctx);
  registerPreviewTools(ctx);
  registerE2eTools(ctx);

  return server;
}

export function createInboundMcpRouter(opts: InboundMcpOptions): Hono {
  const r = new Hono();

  r.all("*", async (c) => {
    const rawToken = extractBearerToken(c.req.header("authorization"));
    const auth = rawToken ? await opts.tokenStore.authenticate(rawToken) : null;
    if (!auth) {
      const resourceMetadataUrl = `${normalizeBaseUrl(opts.controlPlaneUrl)}/.well-known/oauth-protected-resource`;
      c.header(
        "WWW-Authenticate",
        `Bearer realm="sdlc-ai-mcp", resource_metadata="${resourceMetadataUrl}"`,
      );
      return c.json({ error: "Invalid or missing MCP Bearer token" }, 401);
    }

    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.json({ error: "Method Not Allowed. Use POST for stateless MCP Streamable HTTP." }, 405);
    }

    const server = createConfiguredMcpServer(auth, opts);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  return r;
}

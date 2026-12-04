import { Hono } from "hono";
import { cors } from "hono/cors";
import type { ZodType, ZodTypeDef } from "zod";
import { API_PATHS, redactSecrets } from "@sdlc-ai/shared";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { GitHubApiError } from "../integrations/github.js";
import { listAvailableOpenCodeModels } from "../integrations/opencode-models.js";
import { createInboundMcpRouter } from "../mcp/server.js";
import { DbMcpTokenStore, type McpTokenStore } from "../mcp/tokens.js";
import type { Deps } from "../pipeline/deps.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import { eventRoutes } from "./events.js";
import { createInternalRouter, resolveConfiguredLlmProvider } from "./internal.js";
import { resolveConfiguredMcpServer } from "./mcp-proxy.js";
import { mcpTokensRoutes } from "./mcp-tokens.js";
import { projectsRoutes } from "./projects.js";
import { taskRoutes } from "./tasks.js";

export interface CreateAppOptions {
  controlPlaneUrl?: string;
  mcpTokenStore?: McpTokenStore;
}

function isMcpPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/api/mcp" ||
    pathname.startsWith("/api/mcp/")
  );
}

export function createApp(workflow: WorkflowService, options: CreateAppOptions = {}): Hono {
  const deps: Deps = workflow.deps;
  const app = new Hono();

  if (deps.executionPlane instanceof FakeExecutionPlane) {
    deps.executionPlane.setCallbacks({
      getRunSpec: async (runId) =>
        (await workflow.getRunSpec(runId)) ?? (await workflow.preview.getRunSpecForPreview(runId)),
      onLogs: async (runId, batch) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewLogs(runId, batch)
          : workflow.onWorkerLogs(runId, batch),
      onComplete: async (runId, payload) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewComplete(runId, payload)
          : workflow.onWorkerComplete(runId, payload),
      getRunControl: async (runId) =>
        (await workflow.getWorkerControl(runId)) ?? (await workflow.preview.getPreviewControl(runId)),
      onRunState: (runId, report) => workflow.handleWorkerState(runId, report),
      onProxyUsage: (runId, delta) => workflow.recordProxyUsage(runId, delta),
      onPreviewReady: (runId, payload) => workflow.preview.onPreviewReady(runId, payload),
    });
  }

  const controlPlaneUrl = options.controlPlaneUrl ?? env.CONTROL_PLANE_URL;
  const tokenStore = options.mcpTokenStore ?? new DbMcpTokenStore(deps.db);

  const allowedOrigins = new Set([
    new URL(controlPlaneUrl).origin,
    ...parseOrigins(env.CORS_ALLOWED_ORIGINS),
  ]);

  const mcpCors = cors({
    origin: "*",
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "Accept", "Mcp-Session-Id", "MCP-Protocol-Version"],
    exposeHeaders: ["Mcp-Session-Id", "MCP-Protocol-Version"],
    credentials: false,
  });

  const defaultCors = cors({
    origin: (origin) => (allowedOrigins.has(origin) ? origin : ""),
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  });

  app.use("*", async (c, next) => {
    if (isMcpPath(c.req.path)) {
      return mcpCors(c, next);
    }
    const reqOrigin = c.req.header("origin");
    if (reqOrigin !== undefined && !allowedOrigins.has(reqOrigin)) {
      return c.json({ error: "Origin not allowed" }, 403);
    }
    return defaultCors(c, next);
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(err.code ? { error: err.message, code: err.code } : { error: err.message }, err.status as 400);
    }
    if (isGitHubError(err)) {
      const safe = redactSecrets(err.message, []);
      console.error(`[api] ${c.req.method} ${c.req.path} — GitHub ${err.status}: ${safe}`);
      return c.json(
        {
          error: `GitHub rejected the request (${err.status}): ${safe}. Check the Project's GitHub token and repository access.`,
          code: "GITHUB_ERROR",
        },
        502,
      );
    }
    console.error(`[api] ${c.req.method} ${c.req.path}`, err);
    return c.json({ error: "Internal Server Error" }, 500);
  });
  app.notFound((c) => c.json({ error: "Not Found" }, 404));

  const internalRouter = createInternalRouter({
    runTokenSecret: deps.runTokenSecret,
    artifacts: deps.artifacts,
    sandbox: workflow.sandboxManager,
    getRunSpec: async (runId) =>
      (await workflow.getRunSpec(runId)) ?? (await workflow.preview.getRunSpecForPreview(runId)),
    getSecretsForRun: (projectId, runId) => workflow.getSecretsForRun(projectId, runId),
    onLogs: async (runId, batch) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewLogs(runId, batch)
        : workflow.onWorkerLogs(runId, batch),
    recordArtifact: (input) => workflow.recordArtifact(input),
    onComplete: async (runId, payload) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewComplete(runId, payload)
        : workflow.onWorkerComplete(runId, payload),
    getRunControl: async (runId) =>
      (await workflow.getWorkerControl(runId)) ?? (await workflow.preview.getPreviewControl(runId)),
    onRunState: (runId, report) => workflow.handleWorkerState(runId, report),
    onProxyUsage: (runId, delta) => workflow.recordProxyUsage(runId, delta),
    onPreviewReady: (runId, payload) => workflow.preview.onPreviewReady(runId, payload),
    getProjectGitTarget: async (projectId) => {
      const runtime = await deps.registry.forProject(projectId).catch(() => null);
      if (!runtime) return null;
      const githubToken = runtime.secrets.GITHUB_TOKEN;
      if (!githubToken) return null;
      return {
        owner: runtime.project.owner,
        repo: runtime.project.repo,
        githubToken,
      };
    },
    resolveLlmProvider: async (projectId, provider) => {
      const runtime = await deps.registry.forProject(projectId).catch(() => null);
      return resolveConfiguredLlmProvider(
        provider,
        runtime?.config ?? null,
        runtime?.secrets ?? {},
        {
          OPENCODE_API_KEY: env.OPENCODE_API_KEY,
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
          OPENAI_API_KEY: env.OPENAI_API_KEY,
          GEMINI_API_KEY: env.GEMINI_API_KEY,
        },
      );
    },
    resolveMcpServer: async (projectId, serverId, configOverride) => {
      const runtime = await deps.registry.forProject(projectId).catch(() => null);
      if (!runtime) return null;
      return resolveConfiguredMcpServer(serverId, configOverride ?? runtime.config, runtime.secrets);
    },
  });

  // Defense-in-depth: ALB blocks /internal/* at the edge, and this guard rejects
  // anything that arrives through an external proxy (ALB/CloudFront/other
  // reverse proxies always inject a trace or forwarded-for header).
  app.use("/internal/*", async (c, next) => {
    if (c.req.header("x-amzn-trace-id") || c.req.header("x-forwarded-for")) {
      return c.json({ error: "Internal routes are not accessible via external proxy" }, 403);
    }
    await next();
  });

  app.route("/", internalRouter);

  const apiRouter = new Hono();
  apiRouter.get(API_PATHS.health, (c) => c.json({ ok: true, at: new Date().toISOString() }));
  apiRouter.get(API_PATHS.models, async (c) => {
    const projectId = c.req.query("projectId")?.trim() || undefined;
    const refreshParam = c.req.query("refresh")?.trim().toLowerCase();
    const refresh = refreshParam === "true" || refreshParam === "1";

    const runtime = projectId ? await deps.registry.forProject(projectId) : null;
    const goResolved = resolveConfiguredLlmProvider(
      "opencode-go",
      runtime?.config ?? null,
      runtime?.secrets ?? {},
      { OPENCODE_API_KEY: env.OPENCODE_API_KEY },
    );
    const zenResolved = resolveConfiguredLlmProvider(
      "opencode",
      runtime?.config ?? null,
      runtime?.secrets ?? {},
      { OPENCODE_API_KEY: env.OPENCODE_API_KEY },
    );

    const result = await listAvailableOpenCodeModels({
      fakes: env.SDLC_FAKES,
      goBaseUrl: goResolved?.baseUrl ?? runtime?.config.agent.providers["opencode-go"]?.baseUrl,
      zenBaseUrl: zenResolved?.baseUrl ?? runtime?.config.agent.providers.opencode?.baseUrl,
      goApiKey: goResolved?.apiKey,
      zenApiKey: zenResolved?.apiKey,
      defaultModels: {
        developer: env.MODEL_DEVELOPER,
        fast: env.MODEL_FAST,
      },
      refresh,
    });
    return c.json(result);
  });
  apiRouter.route(API_PATHS.tasks, taskRoutes(deps, workflow));
  apiRouter.route(API_PATHS.projects, projectsRoutes(deps, workflow));
  apiRouter.route(API_PATHS.mcpTokens, mcpTokensRoutes(tokenStore));
  apiRouter.route(API_PATHS.events, eventRoutes(deps.bus));

  const inboundMcpRouter = createInboundMcpRouter({
    deps,
    workflow,
    tokenStore,
    controlPlaneUrl,
  });
  app.route("/mcp", inboundMcpRouter);
  app.route("/api/mcp", inboundMcpRouter);

  app.route("/api", apiRouter);
  app.route("/", apiRouter);

  return app;
}

function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      origins.push(new URL(trimmed).origin);
    } catch {
      // Ignore malformed origin entries rather than failing boot.
    }
  }
  return origins;
}

function isGitHubError(err: unknown): err is Error & { status: number } {
  if (err instanceof GitHubApiError && typeof err.status === "number") {
    return true;
  }
  return err instanceof Error && typeof (err as { status?: unknown }).status === "number" && "request" in err;
}

export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

export async function parseBody<T>(request: Request, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  const result = schema.safeParse(await readJson(request));
  if (!result.success) {
    throw new HttpError(
      400,
      result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  }
  return result.data;
}

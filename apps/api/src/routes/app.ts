import { Hono } from "hono";
import { cors } from "hono/cors";
import { API_PATHS, redactSecrets, type AuthMode } from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../artifacts/store.js";
import { createCsrfMiddleware } from "../auth/csrf.js";
import { createAuthMiddleware, getAuth } from "../auth/middleware.js";
import { sessionCookieName } from "../auth/session.js";
import { env, isDockerExecutionPlane } from "../env.js";
import { HttpError } from "../errors.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { GitHubApiError } from "../integrations/github.js";
import { resolveAvailableModelsForOrg } from "../integrations/models-resolver.js";
import {
  createOAuthProtectedRouter,
  createOAuthPublicHandlers,
  createOAuthWellKnownRouter,
  DbMcpOAuthStore,
  type McpOAuthStore,
} from "../mcp/oauth.js";
import { createInboundMcpRouter } from "../mcp/server.js";
import { DbMcpTokenStore, type McpTokenStore } from "../mcp/tokens.js";
import type { Deps } from "../pipeline/deps.js";
import { deleteOrganizationRecord } from "../pipeline/projects-service.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import type { OutboundDnsLookupFn } from "../security/outbound-url.js";
import { authRoutes } from "./auth.js";
import { parseBody, readJson } from "./body.js";
import { e2eRoutes } from "./e2e.js";
import { eventRoutes } from "./events.js";
import { githubAppProtectedRoutes, githubAppPublicRoutes } from "./github-app.js";
import { createInternalRouter, resolveConfiguredLlmProvider } from "./internal.js";
import { resolveConfiguredMcpServer } from "./mcp-proxy.js";
import { mcpTokensRoutes } from "./mcp-tokens.js";
import { orgRoutes } from "./orgs.js";
import { projectsRoutes } from "./projects.js";
import { taskRoutes } from "./tasks.js";

export { parseBody, readJson };

export interface GitHubOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  fetchFn?: typeof fetch;
}

export interface CreateAppOptions {
  controlPlaneUrl?: string;
  mcpTokenStore?: McpTokenStore;
  mcpOAuthStore?: McpOAuthStore;
  authMode?: AuthMode;
  allowPlatformLlmFallback?: boolean;
  githubOAuthConfig?: GitHubOAuthConfig;
  lookupFn?: OutboundDnsLookupFn;
  fetchFn?: typeof fetch;
}

function isMcpOrOAuthPublicPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/api/mcp" ||
    pathname.startsWith("/api/mcp/") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/oauth/register" ||
    pathname === "/api/oauth/token" ||
    pathname === "/api/oauth/revoke" ||
    pathname === "/oauth/register" ||
    pathname === "/oauth/token" ||
    pathname === "/oauth/revoke"
  );
}

export function createApp(workflow: WorkflowService, options: CreateAppOptions = {}): Hono {
  const deps: Deps = workflow.deps;
  const app = new Hono();

  if (deps.executionPlane instanceof FakeExecutionPlane) {
    deps.executionPlane.setCallbacks({
      getRunSpec: async (runId) =>
        (await workflow.getRunSpec(runId)) ??
        (await workflow.preview.getRunSpecForPreview(runId)) ??
        (await workflow.e2e.getRunSpec(runId)),
      onLogs: async (runId, batch) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewLogs(runId, batch)
          : (await workflow.e2e.isE2eRun(runId))
            ? workflow.e2e.onLogs(runId, batch)
            : workflow.onWorkerLogs(runId, batch),
      onChat: (runId, batch) => workflow.onWorkerChat(runId, batch),
      onComplete: async (runId, payload) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewComplete(runId, payload)
          : (await workflow.e2e.isE2eRun(runId))
            ? workflow.e2e.onComplete(runId, payload)
            : workflow.onWorkerComplete(runId, payload),
      getRunControl: async (runId) =>
        (await workflow.getWorkerControl(runId)) ??
        (await workflow.preview.getPreviewControl(runId)) ??
        (await workflow.e2e.getControl(runId)),
      onRunState: (runId, report) => workflow.handleWorkerState(runId, report),
      onProxyUsage: (runId, delta) => workflow.recordProxyUsage(runId, delta),
      onPreviewReady: (runId, payload) => workflow.preview.onPreviewReady(runId, payload),
      uploadArtifact: async (input) => {
        const keyPrefix = input.runScope === "e2e" ? `e2e-runs/${input.runId}` : `tasks/${input.taskId}/runs/${input.runId}`;
        const stored = await TenantArtifactStore.forOrg(deps.artifacts, input.orgId).put(
          `${keyPrefix}/${input.name}`,
          input.body,
          input.contentType,
        );
        if (input.runScope === "e2e") {
          await workflow.e2e.recordArtifact({
            orgId: input.orgId,
            runId: input.runId,
            taskId: input.taskId,
            projectId: input.projectId,
            stageId: input.stageId,
            runScope: "e2e",
            type: input.type,
            name: input.name,
            storageKey: stored.storageKey,
            contentType: stored.contentType,
            sizeBytes: stored.sizeBytes,
          });
        } else {
          await workflow.recordArtifact({
            runId: input.runId,
            taskId: input.taskId,
            projectId: input.projectId,
            stageId: input.stageId,
            type: input.type,
            name: input.name,
            storageKey: stored.storageKey,
            contentType: stored.contentType,
            sizeBytes: stored.sizeBytes,
          });
        }
      },
    });
  }

  const controlPlaneUrl = options.controlPlaneUrl ?? env.CONTROL_PLANE_URL;
  const oauthStore = options.mcpOAuthStore ?? new DbMcpOAuthStore(deps.dbScope);
  const tokenStore = options.mcpTokenStore ?? new DbMcpTokenStore(deps.dbScope, oauthStore);
  const authMode: AuthMode = options.authMode ?? env.AUTH_MODE;
  const allowPlatformLlmFallback = options.allowPlatformLlmFallback ?? env.ALLOW_PLATFORM_LLM_FALLBACK;
  const githubOAuthClientId = options.githubOAuthConfig?.clientId ?? env.GITHUB_OAUTH_CLIENT_ID;
  const githubOAuthClientSecret = options.githubOAuthConfig?.clientSecret ?? env.GITHUB_OAUTH_CLIENT_SECRET;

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
    allowHeaders: ["Content-Type", "Authorization", "X-Org-Id"],
    credentials: true,
  });

  app.use("*", async (c, next) => {
    if (isMcpOrOAuthPublicPath(c.req.path)) {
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

  const envLlmKeys: Record<string, string | undefined> = allowPlatformLlmFallback
    ? {
        OPENCODE_API_KEY: env.OPENCODE_API_KEY,
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        GEMINI_API_KEY: env.GEMINI_API_KEY,
      }
    : {};

  const internalRouter = createInternalRouter({
    runTokenSecret: deps.runTokenSecret,
    artifacts: deps.artifacts,
    sandbox: workflow.sandboxManager,
    allowLocalOllama: isDockerExecutionPlane(env.EXECUTION_PLANE),
    lookupFn: options.lookupFn,
    fetch: options.fetchFn,
    getRunSpec: async (runId) =>
      (await workflow.getRunSpec(runId)) ??
      (await workflow.preview.getRunSpecForPreview(runId)) ??
      (await workflow.e2e.getRunSpec(runId)),
    getSecretsForRun: (orgId, projectId, runId) => workflow.getSecretsForRun(orgId, projectId, runId),
    onLogs: async (runId, batch) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewLogs(runId, batch)
        : (await workflow.e2e.isE2eRun(runId))
          ? workflow.e2e.onLogs(runId, batch)
          : workflow.onWorkerLogs(runId, batch),
    onChat: (runId, batch) => workflow.onWorkerChat(runId, batch),
    recordArtifact: async (input) =>
      input.runScope === "e2e" || (await workflow.e2e.isE2eRun(input.runId))
        ? workflow.e2e.recordArtifact(input)
        : workflow.recordArtifact(input),
    onComplete: async (runId, payload) =>
      (await workflow.preview.isPreviewRun(runId))
        ? workflow.preview.onPreviewComplete(runId, payload)
        : (await workflow.e2e.isE2eRun(runId))
          ? workflow.e2e.onComplete(runId, payload)
          : workflow.onWorkerComplete(runId, payload),
    getRunControl: async (runId) =>
      (await workflow.getWorkerControl(runId)) ??
      (await workflow.preview.getPreviewControl(runId)) ??
      (await workflow.e2e.getControl(runId)),
    onRunState: (runId, report) => workflow.handleWorkerState(runId, report),
    onProxyUsage: (runId, delta) => workflow.recordProxyUsage(runId, delta),
    onPreviewReady: (runId, payload) => workflow.preview.onPreviewReady(runId, payload),
    getProjectGitTarget: async (orgId, projectId) => {
      const runtime = await deps.registry.forProject(orgId, projectId).catch(() => null);
      if (!runtime) return null;
      const githubToken = await runtime.resolveVcsToken().catch(() => "");
      if (!githubToken) return null;
      return {
        owner: runtime.primaryRepo.owner,
        repo: runtime.primaryRepo.repo,
        githubToken,
      };
    },
    resolveLlmProvider: async (orgId, projectId, provider) => {
      const runtime = await deps.registry.forProject(orgId, projectId).catch(() => null);
      return resolveConfiguredLlmProvider(
        provider,
        runtime?.config ?? null,
        runtime?.secrets ?? {},
        envLlmKeys,
      );
    },
    resolveMcpServer: async (orgId, projectId, serverId, configOverride) => {
      const runtime = await deps.registry.forProject(orgId, projectId).catch(() => null);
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

  const csrfMiddleware = createCsrfMiddleware({
    allowedOrigins,
    sessionCookieName: sessionCookieName(controlPlaneUrl),
  });

  const authMiddleware = createAuthMiddleware({
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode,
    controlPlaneUrl,
    sessionTtlDays: env.SESSION_TTL_DAYS,
    tokenStore,
  });

  const apiRouter = new Hono();
  apiRouter.use("*", csrfMiddleware);

  // Public routes on apiRouter (each manages its own auth/HMAC/state verification).
  apiRouter.get(API_PATHS.health, (c) => c.json({ ok: true, at: new Date().toISOString() }));
  apiRouter.route(
    "/",
    authRoutes({
      dbScope: deps.dbScope,
      vault: deps.vault,
      authMode,
      controlPlaneUrl,
      sessionTtlDays: env.SESSION_TTL_DAYS,
      stateSecret: deps.runTokenSecret,
      githubOAuthClientId,
      githubOAuthClientSecret,
      githubAppEnabled: deps.githubApp.isEnabled(),
      fetchFn: options.githubOAuthConfig?.fetchFn,
    }),
  );
  apiRouter.route(
    "/",
    githubAppPublicRoutes({
      dbScope: deps.dbScope,
      vault: deps.vault,
      authMode,
      controlPlaneUrl,
      sessionTtlDays: env.SESSION_TTL_DAYS,
      githubApp: deps.githubApp,
      githubOAuthClientId,
      githubOAuthClientSecret,
      registry: deps.registry,
    }),
  );

  // Protected routes on apiRouter.
  const protectedApi = new Hono();
  protectedApi.use("*", authMiddleware);

  protectedApi.get(API_PATHS.models, async (c) => {
    const auth = getAuth(c);
    const projectId = c.req.query("projectId")?.trim() || undefined;
    const refreshParam = c.req.query("refresh")?.trim().toLowerCase();
    const refresh = refreshParam === "true" || refreshParam === "1";

    const result = await resolveAvailableModelsForOrg({
      deps,
      orgId: auth.orgId,
      projectId,
      refresh,
      allowPlatformLlmFallback,
      lookupFn: options.lookupFn,
    });
    return c.json(result);
  });

  protectedApi.route(
    "/",
    orgRoutes({
      dbScope: deps.dbScope,
      vault: deps.vault,
      authMode,
      controlPlaneUrl,
      sessionTtlDays: env.SESSION_TTL_DAYS,
      registry: deps.registry,
      onDeleteOrg: (orgId) => deleteOrganizationRecord(deps, workflow, orgId),
    }),
  );
  protectedApi.route(
    "/",
    githubAppProtectedRoutes({
      dbScope: deps.dbScope,
      vault: deps.vault,
      authMode,
      controlPlaneUrl,
      sessionTtlDays: env.SESSION_TTL_DAYS,
      githubApp: deps.githubApp,
      githubOAuthClientId,
      githubOAuthClientSecret,
      registry: deps.registry,
    }),
  );
  protectedApi.route(API_PATHS.tasks, taskRoutes(deps, workflow));
  protectedApi.route(API_PATHS.projects, projectsRoutes(deps, workflow));
  protectedApi.route(API_PATHS.e2eRuns, e2eRoutes(deps, workflow));
  protectedApi.route(API_PATHS.mcpTokens, mcpTokensRoutes(tokenStore));
  protectedApi.route("/oauth", createOAuthProtectedRouter({ oauthStore, controlPlaneUrl }));
  protectedApi.route(API_PATHS.events, eventRoutes(deps.bus, deps.dbScope));

  apiRouter.route("/", protectedApi);

  // Public OAuth 2.1 discovery, dynamic client registration, token & revocation endpoints.
  app.route("/.well-known", createOAuthWellKnownRouter({ controlPlaneUrl }));
  const publicOAuthHandlers = createOAuthPublicHandlers({ oauthStore });
  app.post("/api/oauth/register", publicOAuthHandlers.handleRegister);
  app.post("/oauth/register", publicOAuthHandlers.handleRegister);
  app.post("/api/oauth/token", publicOAuthHandlers.handleToken);
  app.post("/oauth/token", publicOAuthHandlers.handleToken);
  app.post("/api/oauth/revoke", publicOAuthHandlers.handleRevoke);
  app.post("/oauth/revoke", publicOAuthHandlers.handleRevoke);

  const inboundMcpRouter = createInboundMcpRouter({
    deps,
    workflow,
    tokenStore,
    controlPlaneUrl,
    allowPlatformLlmFallback,
    lookupFn: options.lookupFn,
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

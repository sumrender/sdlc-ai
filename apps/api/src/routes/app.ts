import { Hono } from "hono";
import { cors } from "hono/cors";
import { API_PATHS, redactSecrets, type AuthMode } from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../artifacts/store.js";
import { createCsrfMiddleware } from "../auth/csrf.js";
import { createAuthMiddleware, getAuth } from "../auth/middleware.js";
import { sessionCookieName } from "../auth/session.js";
import { env, isDockerExecutionPlane } from "../env.js";
import { sql } from "drizzle-orm";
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
import { bodyLimit } from "../middleware/body-limit.js";
import { rateLimit, RateLimiter } from "../middleware/rate-limit.js";
import type { Deps } from "../pipeline/deps.js";
import { deleteOrganizationRecord } from "../pipeline/projects-service.js";
import type { WorkflowService } from "../pipeline/workflow.js";
import type { OutboundDnsLookupFn } from "../security/outbound-url.js";
import { createRunLivenessProbe, type RunLivenessProbe } from "../security/run-liveness.js";
import { authRoutes } from "./auth.js";
import { parseBody, readJson } from "./body.js";
import { e2eRoutes } from "./e2e.js";
import { eventRoutes } from "./events.js";
import { GITHUB_WEBHOOK_MAX_BODY_BYTES, githubAppProtectedRoutes, githubAppPublicRoutes } from "./github-app.js";
import { createInternalRouter, resolveConfiguredLlmProvider } from "./internal.js";
import { resolveConfiguredMcpServer } from "./mcp-proxy.js";
import { fakeMcpServerProbe } from "./mcp-probe.js";
import { mcpTokensRoutes } from "./mcp-tokens.js";
import { orgRoutes, userOnlyBootstrapAuthRoutes } from "./orgs.js";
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
  /** Default request-body cap for /api and /mcp (bytes). Defaults to `MAX_REQUEST_BODY_BYTES`. */
  maxRequestBodyBytes?: number;
  /** Per-client-IP rate limiting. `false` disables; defaults to the `RATE_LIMIT_*` env settings. */
  rateLimit?: false | Partial<RateLimitSettings>;
  /** Run-liveness probe override (tests). Defaults to a DB-backed probe over all run tables. */
  getRunLiveness?: RunLivenessProbe;
  /** Readiness DB probe override (tests). */
  readinessCheck?: () => Promise<void>;
}

export interface RateLimitSettings {
  windowMs: number;
  authMax: number;
  webhookMax: number;
  mcpMax: number;
  apiMax: number;
  trustedProxyHops: number;
}

const READINESS_TIMEOUT_MS = 2_000;

const STRICT_AUTH_PATHS: ReadonlySet<string> = new Set([
  "/auth/github",
  "/auth/github/callback",
  "/auth/dev-login",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
]);

function stripApiPrefix(pathname: string): string {
  return pathname === "/api" ? "/" : pathname.startsWith("/api/") ? pathname.slice(4) : pathname;
}

type RateLimitGroup = "auth" | "webhook" | "mcp" | "api" | null;

/** Maps a request path to its rate-limit budget (`null` = not limited). */
export function rateLimitGroupForPath(pathname: string): RateLimitGroup {
  // Worker callbacks authenticate with run/sandbox JWTs and are unreachable through the ALB.
  if (pathname.startsWith("/internal/")) return null;
  const path = stripApiPrefix(pathname);
  // Load-balancer health checks must never be throttled.
  if (path === "/health" || path.startsWith("/health/")) return null;
  if (STRICT_AUTH_PATHS.has(path)) return "auth";
  if (path === "/github/webhooks") return "webhook";
  if (path === "/mcp" || path.startsWith("/mcp/")) return "mcp";
  return "api";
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

  // ---- Request body caps ----------------------------------------------------
  // Everything outside /internal/* gets a small default cap, enforced before the
  // body is buffered (Content-Length) and while streaming (chunked). /internal/*
  // routes enforce their own explicit, larger caps (artifacts, git packs, LLM).
  const defaultMaxBodyBytes = options.maxRequestBodyBytes ?? env.MAX_REQUEST_BODY_BYTES;
  app.use(
    "*",
    bodyLimit({
      resolveMaxBytes: (c) => {
        const pathname = c.req.path;
        if (pathname.startsWith("/internal/")) return null;
        if (stripApiPrefix(pathname) === "/github/webhooks") return GITHUB_WEBHOOK_MAX_BODY_BYTES;
        return defaultMaxBodyBytes;
      },
    }),
  );

  // ---- Rate limiting --------------------------------------------------------
  // In-process, per client IP. NOTE: state is per API task; once more than one
  // task runs behind the ALB this must move to a shared store (see RateLimiter).
  const rateLimitSettings: RateLimitSettings | null =
    options.rateLimit === false || (options.rateLimit === undefined && !env.RATE_LIMIT_ENABLED)
      ? null
      : {
          windowMs: env.RATE_LIMIT_WINDOW_SEC * 1000,
          authMax: env.RATE_LIMIT_AUTH_MAX,
          webhookMax: env.RATE_LIMIT_WEBHOOK_MAX,
          mcpMax: env.RATE_LIMIT_MCP_MAX,
          apiMax: env.RATE_LIMIT_API_MAX,
          trustedProxyHops: env.RATE_LIMIT_TRUSTED_PROXY_HOPS,
          ...(options.rateLimit ?? {}),
        };
  if (rateLimitSettings) {
    const { windowMs, trustedProxyHops } = rateLimitSettings;
    const limiters = {
      auth: rateLimit({ limiter: new RateLimiter({ max: rateLimitSettings.authMax, windowMs }), scope: "auth", trustedProxyHops }),
      webhook: rateLimit({
        limiter: new RateLimiter({ max: rateLimitSettings.webhookMax, windowMs }),
        scope: "webhook",
        trustedProxyHops,
      }),
      mcp: rateLimit({ limiter: new RateLimiter({ max: rateLimitSettings.mcpMax, windowMs }), scope: "mcp", trustedProxyHops }),
      api: rateLimit({ limiter: new RateLimiter({ max: rateLimitSettings.apiMax, windowMs }), scope: "api", trustedProxyHops }),
    };
    app.use("*", async (c, next) => {
      const group = rateLimitGroupForPath(c.req.path);
      return group ? limiters[group](c, next) : next();
    });
  }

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
    maxArtifactBytes: env.MAX_ARTIFACT_UPLOAD_BYTES,
    getRunLiveness: options.getRunLiveness ?? createRunLivenessProbe(deps.dbScope),
    runCompletionGraceMs: env.RUN_TOKEN_COMPLETION_GRACE_SEC * 1000,
    onUnattributedProxyUsage: (event) => {
      // No table exists yet for sandbox/task-level usage, so make the gap durable
      // and queryable in the logs rather than losing it.
      console.warn(`[llm-proxy] unattributed-usage ${JSON.stringify(event)}`);
    },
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

  const authMiddlewareDeps = {
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode,
    controlPlaneUrl,
    sessionTtlDays: env.SESSION_TTL_DAYS,
    tokenStore,
  };
  const authMiddleware = createAuthMiddleware(authMiddlewareDeps);

  const apiRouter = new Hono();
  apiRouter.use("*", csrfMiddleware);

  // Public routes on apiRouter (each manages its own auth/HMAC/state verification).
  // Liveness: cheap, no dependencies — this is what the ALB target group polls.
  apiRouter.get(API_PATHS.health, (c) => c.json({ ok: true, at: new Date().toISOString() }));
  // Readiness: proves the database is reachable. Deliberately returns no error detail.
  const readinessCheck =
    options.readinessCheck ??
    (async () => {
      await deps.dbScope.system().query((tx) => tx.execute(sql`select 1`));
    });
  apiRouter.get(`${API_PATHS.health}/ready`, async (c) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        readinessCheck(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("readiness check timed out")), READINESS_TIMEOUT_MS);
        }),
      ]);
      return c.json({ ok: true, at: new Date().toISOString() });
    } catch (err) {
      console.error("[api] readiness check failed:", err instanceof Error ? err.message : String(err));
      return c.json({ ok: false }, 503);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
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

  // Browser-session-only bootstrap endpoints (POST /orgs, POST /invitations/:token/accept): resolve
  // user-only auth before `protectedApi`'s org auth runs. Must be mounted before `protectedApi`.
  apiRouter.route("/", userOnlyBootstrapAuthRoutes(authMiddlewareDeps));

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
  protectedApi.route(
    API_PATHS.projects,
    // Composition root picks the MCP "test connection" adapter; fakes mode never probes the network.
    projectsRoutes(deps, workflow, env.SDLC_FAKES ? { probeMcpServer: fakeMcpServerProbe } : {}),
  );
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

import fs from "node:fs";
import path from "node:path";
import { DEFAULT_RUNTIME_IMAGE } from "@sdlc-ai/shared";
import { z } from "zod";

for (const candidate of [path.resolve(process.cwd(), ".env"), path.resolve(process.cwd(), "../../.env")]) {
  if (fs.existsSync(candidate)) {
    try {
      process.loadEnvFile(candidate);
    } catch {
      // already loaded or unreadable; fall through to process.env
    }
  }
}

// .env files commonly leave keys blank; treat "" as unset so defaults apply.
const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);
const optional = () => z.preprocess(blankToUndefined, z.string().optional());
const withDefault = (value: string) => z.preprocess(blankToUndefined, z.string().default(value));
const flag = () => z.preprocess((v) => v === "true" || v === "1", z.boolean());
const flagWithDefault = (value: boolean) =>
  z.preprocess((v) => (v === undefined || v === "" ? value : v === "true" || v === "1"), z.boolean());

const EnvBaseSchema = z.object({
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().default(3998)),
  DATABASE_URL: z.string().min(1),
  // Master 32-byte key (64 hex chars or base64) used to AES-256-GCM encrypt per-project secrets in Postgres.
  SECRETS_ENCRYPTION_KEY: optional(),
  SECRETS_ENCRYPTION_KEY_PREVIOUS: optional(),
  // HMAC secret for signing short-lived worker run JWTs (derived from SECRETS_ENCRYPTION_KEY if unset).
  RUN_TOKEN_SECRET: optional(),
  // ---- Auth & Sessions -----------------------------------------------------
  AUTH_MODE: z.preprocess(blankToUndefined, z.enum(["required", "dev"]).optional()),
  ALLOW_PLATFORM_LLM_FALLBACK: z.preprocess(blankToUndefined, z.enum(["true", "false", "1", "0"]).optional()),
  SESSION_TTL_DAYS: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(90).default(14)),
  // ---- GitHub OAuth & GitHub App -------------------------------------------
  GITHUB_OAUTH_CLIENT_ID: optional(),
  GITHUB_OAUTH_CLIENT_SECRET: optional(),
  GITHUB_APP_ID: optional(),
  GITHUB_APP_SLUG: optional(),
  GITHUB_APP_PRIVATE_KEY: optional(),
  GITHUB_APP_WEBHOOK_SECRET: optional(),
  OPENCODE_API_KEY: optional(),
  ANTHROPIC_API_KEY: optional(),
  OPENAI_API_KEY: optional(),
  GEMINI_API_KEY: optional(),
  MODEL_DEVELOPER: withDefault("opencode/deepseek-v4.1-flash-free"),
  MODEL_FAST: withDefault("opencode/deepseek-v4.1-flash-free"),
  CONTROL_PLANE_URL: withDefault("http://localhost:3999"),
  // Comma-separated extra browser origins allowed beyond CONTROL_PLANE_URL's origin.
  CORS_ALLOWED_ORIGINS: optional(),
  WORKER_CONTROL_PLANE_URL: optional(),
  EXECUTION_PLANE: z.preprocess(
    blankToUndefined,
    z.enum(["local-docker", "docker", "ecs", "fake"]).default("local-docker"),
  ),
  RUNTIME_IMAGE: withDefault("sdlc-ai-runtime:local"),
  SANDBOX_IMAGE: withDefault(DEFAULT_RUNTIME_IMAGE),
  DOCKER_BIN: withDefault("docker"),
  ARTIFACTS_DIR: withDefault("./artifacts"),
  S3_ARTIFACTS_BUCKET: optional(),
  S3_ARTIFACTS_PREFIX: optional(),
  AWS_REGION: optional(),
  // ---- ECS Fargate execution plane (required when EXECUTION_PLANE=ecs) -----
  ECS_CLUSTER: optional(),
  ECS_SUBNETS: optional(),
  ECS_SECURITY_GROUPS: optional(),
  ECS_ASSIGN_PUBLIC_IP: flagWithDefault(true),
  ECS_TASK_EXECUTION_ROLE_ARN: optional(),
  ECS_TASK_ROLE_ARN: optional(),
  ECS_LOG_GROUP: optional(),
  ECS_EFS_FILE_SYSTEM_ID: optional(),
  ECS_TASK_FAMILY_PREFIX: withDefault("sdlc-worker"),
  ECS_CPU_ARCHITECTURE: z.preprocess(
    blankToUndefined,
    z.enum(["X86_64", "ARM64"]).default("X86_64"),
  ),
  ECS_WORKER_EPHEMERAL_STORAGE_GIB: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(21).max(200).default(50),
  ),
  MAX_GLOBAL_CONCURRENT_TASKS: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(50).default(4)),
  MAX_PAUSED_RUN_MIN: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(120).default(30)),
  // ---- Task-scoped persistent sandbox --------------------------------------
  TASK_SANDBOX_MODE: z.preprocess(
    blankToUndefined,
    z.enum(["persistent", "oneshot"]).default("persistent"),
  ),
  TASK_SANDBOX_IDLE_TIMEOUT_SEC: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(60).max(7200).default(1200),
  ),
  // ---- Feature Previews ----------------------------------------------------
  PREVIEW_BASE_DOMAIN: optional(),
  PREVIEW_HOST_PREFIX: withDefault("preview-"),
  PREVIEW_SCHEME: z.preprocess(blankToUndefined, z.enum(["http", "https"]).optional()),
  MAX_CONCURRENT_PREVIEWS: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(20).default(3)),
  // ---- Standalone Ephemeral E2E --------------------------------------------
  MAX_CONCURRENT_E2E_RUNS: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(20).default(4)),
  // ---- Request hardening ----------------------------------------------------
  // Default cap for request bodies on /api and /mcp (bytes).
  MAX_REQUEST_BODY_BYTES: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1024).max(64 * 1024 * 1024).default(1024 * 1024),
  ),
  // Cap for worker artifact uploads to /internal/runs/:runId/artifacts (bytes).
  MAX_ARTIFACT_UPLOAD_BYTES: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1024).max(1024 * 1024 * 1024).default(50 * 1024 * 1024),
  ),
  // In-process per-client-IP rate limiting. Defaults to on, except under SDLC_FAKES / NODE_ENV=test.
  RATE_LIMIT_ENABLED: z.preprocess(blankToUndefined, z.enum(["true", "false", "1", "0"]).optional()),
  RATE_LIMIT_WINDOW_SEC: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(3600).default(60)),
  // Unauthenticated auth/OAuth endpoints (login start/callback, oauth register/token/revoke).
  RATE_LIMIT_AUTH_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).default(30)),
  // Unauthenticated GitHub webhook endpoint (keyed by GitHub's delivery IPs).
  RATE_LIMIT_WEBHOOK_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).default(300)),
  RATE_LIMIT_MCP_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).default(600)),
  RATE_LIMIT_API_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).default(1200)),
  // Trusted reverse proxies in front of the API that append to X-Forwarded-For (1 = ALB only, 0 = none).
  RATE_LIMIT_TRUSTED_PROXY_HOPS: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(5).default(1)),
  // Seconds a finished run may still upload final artifacts with its run token.
  RUN_TOKEN_COMPLETION_GRACE_SEC: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(0).max(600).default(60),
  ),
  // Replaces Docker, GitHub and deploy providers with scripted in-memory fakes.
  SDLC_FAKES: flag(),
  // Set to false to leave seeded Tasks untouched on boot (frontend work against seed data).
  SDLC_RESUME_ON_START: z.preprocess((v) => v !== "false" && v !== "0", z.boolean()),
});

export const EnvSchema = EnvBaseSchema.transform((raw, ctx) => {
  const authMode: "required" | "dev" = raw.AUTH_MODE ?? (raw.SDLC_FAKES ? "dev" : "required");
  if (process.env.NODE_ENV === "production" && authMode !== "required") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["AUTH_MODE"],
      message: "AUTH_MODE must be 'required' in production",
    });
    return z.NEVER;
  }

  const allowPlatformLlmFallback =
    raw.ALLOW_PLATFORM_LLM_FALLBACK !== undefined
      ? raw.ALLOW_PLATFORM_LLM_FALLBACK === "true" || raw.ALLOW_PLATFORM_LLM_FALLBACK === "1"
      : raw.SDLC_FAKES || authMode === "dev";

  const rateLimitEnabled =
    raw.RATE_LIMIT_ENABLED !== undefined
      ? raw.RATE_LIMIT_ENABLED === "true" || raw.RATE_LIMIT_ENABLED === "1"
      : !raw.SDLC_FAKES && process.env.NODE_ENV !== "test";

  return {
    ...raw,
    AUTH_MODE: authMode,
    ALLOW_PLATFORM_LLM_FALLBACK: allowPlatformLlmFallback,
    RATE_LIMIT_ENABLED: rateLimitEnabled,
  };
});

export type Env = z.infer<typeof EnvSchema>;

export function isDockerExecutionPlane(plane: Env["EXECUTION_PLANE"]): boolean {
  return plane === "local-docker" || plane === "docker";
}

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env: Env = parsed.data;

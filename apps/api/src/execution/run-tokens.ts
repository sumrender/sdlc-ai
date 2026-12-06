import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RunKind, StageKind } from "@sdlc-ai/shared";
import { z } from "zod";

export const RUN_TOKEN_SCOPES = [
  "spec",
  "logs",
  "artifacts",
  "complete",
  "control",
  "git:read",
  "git:push",
  "llm",
  "mcp",
  "preview",
] as const;

export const RunTokenScopeSchema = z.enum(RUN_TOKEN_SCOPES);
export type RunTokenScope = z.infer<typeof RunTokenScopeSchema>;

export const SANDBOX_TOKEN_SCOPES = [
  "sandbox:bootstrap",
  "sandbox:stream",
  "sandbox:heartbeat",
  "sandbox:refresh",
  "git:read",
  "llm",
  "mcp",
] as const;

export const SandboxTokenScopeSchema = z.enum(SANDBOX_TOKEN_SCOPES);
export type SandboxTokenScope = z.infer<typeof SandboxTokenScopeSchema>;

export const RunTokenClaimsSchema = z.object({
  orgId: z.string().uuid(),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  stageId: z.string().min(1),
  runScope: z.enum(["task", "e2e"]).optional(),
  allowedBranch: z
    .string()
    .min(1)
    .refine((v) => !/[\s\0]/.test(v) && !v.includes(".."), "allowedBranch must not contain whitespace, NUL, or '..'")
    .nullable(),
  scopes: z.array(RunTokenScopeSchema).min(1),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});
export type RunTokenClaims = z.infer<typeof RunTokenClaimsSchema>;

export const SandboxTokenClaimsSchema = z.object({
  kind: z.literal("sandbox"),
  orgId: z.string().uuid(),
  sandboxId: z.string().min(1),
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  scopes: z.array(SandboxTokenScopeSchema).min(1),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});
export type SandboxTokenClaims = z.infer<typeof SandboxTokenClaimsSchema>;

export type RunTokenErrorCode = "INVALID_FORMAT" | "INVALID_SIGNATURE" | "INVALID_CLAIMS" | "EXPIRED" | "FORBIDDEN_SCOPE";

export class RunTokenError extends Error {
  constructor(
    message: string,
    public readonly code: RunTokenErrorCode,
  ) {
    super(message);
    this.name = "RunTokenError";
  }
}

export type RunTokenSecret = string | Buffer;

const DEFAULT_RUN_TOKEN_TTL_SEC = 60 * 60; // 1 hour

let ephemeralDevSecret: Buffer | null = null;
let warnedEphemeralSecret = false;

/**
 * Resolves the HMAC-SHA256 signing key for worker run JWTs:
 * 1. Explicit `RUN_TOKEN_SECRET`
 * 2. Deterministic HMAC-SHA256 subkey derived from `SECRETS_ENCRYPTION_KEY`
 * 3. Process-ephemeral random dev key (warns once)
 */
export function resolveRunTokenSecret(runTokenSecret?: string, secretsEncryptionKey?: string): Buffer {
  const explicit = runTokenSecret?.trim();
  if (explicit && explicit.length > 0) {
    return Buffer.from(explicit, "utf8");
  }

  const master = secretsEncryptionKey?.trim();
  if (master && master.length > 0) {
    return createHmac("sha256", master).update("run-tokens").digest();
  }

  if (!ephemeralDevSecret) {
    ephemeralDevSecret = randomBytes(32);
  }
  if (!warnedEphemeralSecret) {
    warnedEphemeralSecret = true;
    console.warn("[run-tokens] Neither RUN_TOKEN_SECRET nor SECRETS_ENCRYPTION_KEY is set; using ephemeral dev secret");
  }
  return ephemeralDevSecret;
}

function assertNonEmptySecret(secret: RunTokenSecret): Buffer {
  const key = typeof secret === "string" ? Buffer.from(secret, "utf8") : secret;
  if (key.length === 0) {
    throw new RunTokenError("Run token secret must not be empty", "INVALID_SIGNATURE");
  }
  return key;
}

function encodeJsonB64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeB64UrlJson(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new RunTokenError("Malformed JWT base64url segment", "INVALID_FORMAT");
  }
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    throw new RunTokenError("Malformed JWT JSON payload", "INVALID_FORMAT");
  }
}

export interface SignRunTokenInput {
  orgId: string;
  runId: string;
  taskId: string;
  projectId: string;
  stageId: string;
  runScope?: "task" | "e2e";
  allowedBranch: string | null;
  scopes: readonly RunTokenScope[];
  iat?: number;
  exp?: number;
  ttlSec?: number;
}

export function signRunToken(input: SignRunTokenInput, secret: RunTokenSecret): string {
  const key = assertNonEmptySecret(secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const iat = input.iat ?? nowSec;
  const ttl = input.ttlSec ?? DEFAULT_RUN_TOKEN_TTL_SEC;
  const exp = input.exp ?? iat + ttl;

  const claims = RunTokenClaimsSchema.parse({
    orgId: input.orgId,
    runId: input.runId,
    taskId: input.taskId,
    projectId: input.projectId,
    stageId: input.stageId,
    ...(input.runScope ? { runScope: input.runScope } : {}),
    allowedBranch: input.allowedBranch,
    scopes: [...new Set(input.scopes)],
    iat,
    exp,
  });

  const headerB64 = encodeJsonB64Url({ alg: "HS256", typ: "JWT" });
  const payloadB64 = encodeJsonB64Url(claims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = createHmac("sha256", key).update(signingInput).digest("base64url");

  return `${signingInput}.${sigB64}`;
}

const JwtHeaderSchema = z.object({
  alg: z.literal("HS256"),
  typ: z.literal("JWT").optional(),
});

export function verifyRunToken(
  token: string,
  secret: RunTokenSecret,
  options?: { nowMs?: number },
): RunTokenClaims {
  const key = assertNonEmptySecret(secret);
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new RunTokenError("Malformed JWT token", "INVALID_FORMAT");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    throw new RunTokenError("Malformed JWT signature", "INVALID_FORMAT");
  }

  const headerParsed = JwtHeaderSchema.safeParse(decodeB64UrlJson(headerB64));
  if (!headerParsed.success) {
    throw new RunTokenError("Unsupported JWT header or algorithm", "INVALID_FORMAT");
  }

  const expectedSig = createHmac("sha256", key).update(`${headerB64}.${payloadB64}`).digest();
  const actualSig = Buffer.from(sigB64, "base64url");
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new RunTokenError("Invalid run token signature", "INVALID_SIGNATURE");
  }

  const rawClaims = decodeB64UrlJson(payloadB64);
  const parsedClaims = RunTokenClaimsSchema.safeParse(rawClaims);
  if (!parsedClaims.success) {
    throw new RunTokenError(`Invalid run token claims: ${parsedClaims.error.message}`, "INVALID_CLAIMS");
  }

  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  if (parsedClaims.data.exp <= nowSec) {
    throw new RunTokenError("Run token expired", "EXPIRED");
  }

  return parsedClaims.data;
}

const READ_ONLY_AGENT_SCOPES: readonly RunTokenScope[] = [
  "spec",
  "logs",
  "artifacts",
  "complete",
  "control",
  "git:read",
  "llm",
  "mcp",
];

const READ_WRITE_AGENT_SCOPES: readonly RunTokenScope[] = [
  "spec",
  "logs",
  "artifacts",
  "complete",
  "control",
  "git:read",
  "git:push",
  "llm",
  "mcp",
];

const DETERMINISTIC_CHECK_SCOPES: readonly RunTokenScope[] = [
  "spec",
  "logs",
  "artifacts",
  "complete",
  "git:read",
];

const PREVIEW_SCOPES: readonly RunTokenScope[] = [
  "spec",
  "logs",
  "complete",
  "control",
  "git:read",
  "preview",
];

const STANDALONE_E2E_SCOPES: readonly RunTokenScope[] = [
  "spec",
  "logs",
  "artifacts",
  "complete",
  "control",
  "git:read",
];

/** Returns the least-privilege scopes permitted for a stage/run kind. */
export function scopesForStage(stageKind: StageKind, runKind?: RunKind): RunTokenScope[] {
  if (runKind === "PREVIEW") {
    return [...PREVIEW_SCOPES];
  }
  if (runKind === "STANDALONE_E2E") {
    return [...STANDALONE_E2E_SCOPES];
  }
  switch (stageKind) {
    case "PLANNING":
    case "AGENT_REVIEW":
      return [...READ_ONLY_AGENT_SCOPES];
    case "DEVELOPMENT":
      return [...READ_WRITE_AGENT_SCOPES];
    case "VERIFY_COMPONENT":
      return runKind === "VERIFY" ? [...DETERMINISTIC_CHECK_SCOPES] : [...READ_WRITE_AGENT_SCOPES];
    case "COMMAND_GATE":
      return [...DETERMINISTIC_CHECK_SCOPES];
    case "GITHUB_CHECKS":
    case "HUMAN_REVIEW":
    case "DEPLOY":
      throw new RunTokenError(`Stage kind "${stageKind}" does not execute in a worker`, "FORBIDDEN_SCOPE");
  }
}

export interface MintStageRunTokenInput {
  orgId: string;
  runId: string;
  taskId: string;
  projectId: string;
  stageId: string;
  stageKind: StageKind;
  runKind?: RunKind;
  runScope?: "task" | "e2e";
  allowedBranch: string | null;
  scopes?: readonly RunTokenScope[];
  iat?: number;
  exp?: number;
  ttlSec?: number;
}

/**
 * Mints a stage-scoped run JWT, enforcing that PLANNING and AGENT_REVIEW
 * tokens can never obtain `"git:push"` and push-capable tokens bind a branch.
 */
export function mintRunTokenForStage(input: MintStageRunTokenInput, secret: RunTokenSecret): string {
  const scopes = input.scopes ? [...new Set(input.scopes)] : scopesForStage(input.stageKind, input.runKind);

  if ((input.stageKind === "PLANNING" || input.stageKind === "AGENT_REVIEW") && scopes.includes("git:push")) {
    throw new RunTokenError(
      `Stage kind "${input.stageKind}" must never mint "git:push" scope`,
      "FORBIDDEN_SCOPE",
    );
  }

  if (scopes.includes("git:push") && (!input.allowedBranch || input.allowedBranch.trim().length === 0)) {
    throw new RunTokenError(`"git:push" scope requires a non-empty allowedBranch`, "INVALID_CLAIMS");
  }

  return signRunToken(
    {
      orgId: input.orgId,
      runId: input.runId,
      taskId: input.taskId,
      projectId: input.projectId,
      stageId: input.stageId,
      runScope: input.runScope,
      allowedBranch: input.allowedBranch,
      scopes,
      iat: input.iat,
      exp: input.exp,
      ttlSec: input.ttlSec,
    },
    secret,
  );
}

export interface SignSandboxTokenInput {
  orgId: string;
  sandboxId: string;
  taskId: string;
  projectId: string;
  scopes?: readonly SandboxTokenScope[];
  iat?: number;
  exp?: number;
  ttlSec?: number;
}

export function signSandboxToken(input: SignSandboxTokenInput, secret: RunTokenSecret): string {
  const key = assertNonEmptySecret(secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const iat = input.iat ?? nowSec;
  const ttl = input.ttlSec ?? DEFAULT_RUN_TOKEN_TTL_SEC;
  const exp = input.exp ?? iat + ttl;
  const scopes = input.scopes ? [...new Set(input.scopes)] : [...SANDBOX_TOKEN_SCOPES];

  const claims = SandboxTokenClaimsSchema.parse({
    kind: "sandbox",
    orgId: input.orgId,
    sandboxId: input.sandboxId,
    taskId: input.taskId,
    projectId: input.projectId,
    scopes,
    iat,
    exp,
  });

  const headerB64 = encodeJsonB64Url({ alg: "HS256", typ: "JWT" });
  const payloadB64 = encodeJsonB64Url(claims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = createHmac("sha256", key).update(signingInput).digest("base64url");

  return `${signingInput}.${sigB64}`;
}

export function verifySandboxToken(
  token: string,
  secret: RunTokenSecret,
  options?: { nowMs?: number },
): SandboxTokenClaims {
  const key = assertNonEmptySecret(secret);
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new RunTokenError("Malformed JWT token", "INVALID_FORMAT");
  }

  const [headerB64, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    throw new RunTokenError("Malformed JWT signature", "INVALID_FORMAT");
  }

  const headerParsed = JwtHeaderSchema.safeParse(decodeB64UrlJson(headerB64));
  if (!headerParsed.success) {
    throw new RunTokenError("Unsupported JWT header or algorithm", "INVALID_FORMAT");
  }

  const expectedSig = createHmac("sha256", key).update(`${headerB64}.${payloadB64}`).digest();
  const actualSig = Buffer.from(sigB64, "base64url");
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new RunTokenError("Invalid sandbox token signature", "INVALID_SIGNATURE");
  }

  const rawClaims = decodeB64UrlJson(payloadB64);
  const parsedClaims = SandboxTokenClaimsSchema.safeParse(rawClaims);
  if (!parsedClaims.success) {
    throw new RunTokenError(`Invalid sandbox token claims: ${parsedClaims.error.message}`, "INVALID_CLAIMS");
  }

  const nowSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
  if (parsedClaims.data.exp <= nowSec) {
    throw new RunTokenError("Sandbox token expired", "EXPIRED");
  }

  return parsedClaims.data;
}

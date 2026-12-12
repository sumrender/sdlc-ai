import crypto from "node:crypto";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  MCP_TOKEN_ROLES,
  McpOAuthApproveInputSchema,
  type McpOAuthAuthorizeContextResponse,
  type McpOAuthGrantDto,
  type McpTokenRole,
  type OrgMemberRole,
} from "@sdlc-ai/shared";
import { getAuth, ROLE_RANK } from "../auth/middleware.js";
import {
  mcpOAuthClients,
  mcpOAuthCodes,
  mcpOAuthGrants,
  orgMembers,
  projects,
  type McpOAuthGrantRow,
} from "../db/schema.js";
import type { DbScope, DbTx } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import {
  hasMcpRole,
  hashMcpToken,
  normalizeProjectIds,
  orgRoleAllowsMcpAccess,
  type AuthenticatedMcpToken,
} from "./tokens.js";

export const MCP_OAUTH_ACCESS_PREFIX = "sdlc_oa_";
export const MCP_OAUTH_REFRESH_PREFIX = "sdlc_or_";
export const MCP_OAUTH_CLIENT_PREFIX = "sdlc_client_";
export const MCP_OAUTH_CODE_TTL_SEC = 300;
export const MCP_OAUTH_ACCESS_TTL_SEC = 3600;
export const MCP_OAUTH_REFRESH_TTL_SEC = 30 * 24 * 60 * 60;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DESKTOP_CUSTOM_SCHEMES = new Set([
  "cursor:",
  "vscode:",
  "vscode-insiders:",
  "windsurf:",
  "claude:",
  "opencode:",
  "antigravity:",
]);

// Dynamic client registration is unauthenticated, so every accepted (and especially every stored)
// value is bounded in both count and length.
export const MCP_OAUTH_MAX_REDIRECT_URIS = 10;
export const MCP_OAUTH_MAX_REDIRECT_URI_LENGTH = 2048;
export const MCP_OAUTH_MAX_CLIENT_NAME_LENGTH = 120;
const MAX_METADATA_TOKEN_LENGTH = 64;
const MAX_METADATA_LIST_ITEMS = 10;
const MAX_SCOPE_LENGTH = 512;

const RegisterClientSchema = z.object({
  client_name: z.string().trim().min(1).max(MCP_OAUTH_MAX_CLIENT_NAME_LENGTH).optional(),
  redirect_uris: z
    .array(z.string().trim().min(1).max(MCP_OAUTH_MAX_REDIRECT_URI_LENGTH))
    .min(1)
    .max(MCP_OAUTH_MAX_REDIRECT_URIS),
  token_endpoint_auth_method: z.string().trim().max(MAX_METADATA_TOKEN_LENGTH).optional(),
  grant_types: z.array(z.string().trim().max(MAX_METADATA_TOKEN_LENGTH)).max(MAX_METADATA_LIST_ITEMS).optional(),
  response_types: z.array(z.string().trim().max(MAX_METADATA_TOKEN_LENGTH)).max(MAX_METADATA_LIST_ITEMS).optional(),
  scope: z.string().max(MAX_SCOPE_LENGTH).optional(),
});

export interface OAuthClientRegistrationResponse {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: ["authorization_code", "refresh_token"];
  response_types: ["code"];
  client_id_issued_at: number;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export class OAuthProtocolError extends Error {
  constructor(
    public readonly status: 400 | 401,
    public readonly errorCode: string,
    public readonly errorDescription: string,
  ) {
    super(errorDescription);
    this.name = "OAuthProtocolError";
  }
}

export interface McpOAuthStore {
  registerClient(rawBody: unknown): Promise<OAuthClientRegistrationResponse>;
  getAuthorizeContext(params: URLSearchParams, controlPlaneUrl: string): Promise<McpOAuthAuthorizeContextResponse>;
  approveAuthorize(input: {
    userId: string;
    orgId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    state?: string;
    resource?: string;
    role: McpTokenRole;
    projectIds?: readonly string[] | null;
    controlPlaneUrl: string;
  }): Promise<{ redirectUrl: string }>;
  exchangeToken(params: Record<string, string | undefined>): Promise<OAuthTokenResponse>;
  revokeToken(rawToken: string): Promise<void>;
  authenticateAccessToken(rawToken: string): Promise<AuthenticatedMcpToken | null>;
  listGrants(orgId: string): Promise<McpOAuthGrantDto[]>;
  revokeGrant(orgId: string, grantId: string): Promise<{ ok: true }>;
}

function normalizeOriginUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function validateOAuthRedirectUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OAuthProtocolError(400, "invalid_redirect_uri", `Invalid redirect_uri: ${raw}`);
  }

  if (parsed.hash) {
    throw new OAuthProtocolError(400, "invalid_redirect_uri", "redirect_uri must not contain a fragment");
  }

  if (parsed.protocol === "https:") {
    if (!parsed.hostname) {
      throw new OAuthProtocolError(400, "invalid_redirect_uri", "redirect_uri missing hostname");
    }
    return parsed.toString();
  }

  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return parsed.toString();
    }
    throw new OAuthProtocolError(
      400,
      "invalid_redirect_uri",
      "HTTP redirect_uri is only allowed for loopback hosts (localhost, 127.0.0.1, ::1)",
    );
  }

  if (DESKTOP_CUSTOM_SCHEMES.has(parsed.protocol.toLowerCase())) {
    return parsed.toString();
  }

  throw new OAuthProtocolError(
    400,
    "invalid_redirect_uri",
    `Unsupported redirect_uri scheme: ${parsed.protocol}`,
  );
}

export function resolveRequestedMcpRole(scope: string | null | undefined): McpTokenRole {
  if (!scope) return "write";
  const tokens = scope
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  let best: McpTokenRole | null = null;
  for (const token of tokens) {
    const normalized = token.startsWith("mcp:") ? token.slice(4) : token;
    if ((MCP_TOKEN_ROLES as readonly string[]).includes(normalized)) {
      const candidate = normalized as McpTokenRole;
      if (!best || hasMcpRole(candidate, best)) {
        best = candidate;
      }
    }
  }
  return best ?? "write";
}

export function computePkceS256(codeVerifier: string): string {
  return crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

function timingSafeEqualAscii(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "ascii");
  const bufB = Buffer.from(b, "ascii");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function validateResourceMatchesOrigin(resource: string | undefined, controlPlaneUrl: string): string | null {
  if (!resource) return null;
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    throw new HttpError(400, "Invalid resource parameter");
  }
  const expectedOrigin = new URL(controlPlaneUrl).origin;
  if (parsed.origin !== expectedOrigin) {
    throw new HttpError(400, `resource origin ${parsed.origin} does not match server origin ${expectedOrigin}`);
  }
  return normalizeOriginUrl(parsed.toString());
}

async function findOrgRole(tx: DbTx, orgId: string, userId: string): Promise<OrgMemberRole | null> {
  const [row] = await tx
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

function toGrantDto(row: McpOAuthGrantRow): McpOAuthGrantDto {
  return {
    id: row.id,
    orgId: row.orgId,
    userId: row.userId,
    clientId: row.clientId,
    clientName: row.clientName,
    role: row.role,
    projectIds: row.projectIds,
    accessTokenExpiresAt: row.accessTokenExpiresAt.toISOString(),
    refreshTokenExpiresAt: row.refreshTokenExpiresAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function generateOpaqueSecret(prefix: string, byteLength: number = 32): string {
  return `${prefix}${crypto.randomBytes(byteLength).toString("base64url")}`;
}

export class DbMcpOAuthStore implements McpOAuthStore {
  constructor(private readonly dbScope: DbScope) {}

  async registerClient(rawBody: unknown): Promise<OAuthClientRegistrationResponse> {
    const parsed = RegisterClientSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new OAuthProtocolError(
        400,
        "invalid_client_metadata",
        parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }

    const authMethod = parsed.data.token_endpoint_auth_method ?? "none";
    if (authMethod !== "none") {
      throw new OAuthProtocolError(
        400,
        "invalid_client_metadata",
        'Only public PKCE clients (token_endpoint_auth_method="none") are supported',
      );
    }

    const redirectUris = [...new Set(parsed.data.redirect_uris.map((u) => validateOAuthRedirectUri(u)))];
    // URL normalization can lengthen a value (percent-encoding, punycode); re-check what is stored.
    if (redirectUris.some((uri) => uri.length > MCP_OAUTH_MAX_REDIRECT_URI_LENGTH)) {
      throw new OAuthProtocolError(
        400,
        "invalid_redirect_uri",
        `redirect_uri must be at most ${MCP_OAUTH_MAX_REDIRECT_URI_LENGTH} characters`,
      );
    }
    const clientName = parsed.data.client_name ?? "MCP Client";
    const clientId = generateOpaqueSecret(MCP_OAUTH_CLIENT_PREFIX, 16);
    const now = new Date();

    await this.dbScope.system().query((tx) =>
      tx.insert(mcpOAuthClients).values({
        clientId,
        clientName,
        redirectUris,
        tokenEndpointAuthMethod: "none",
        createdAt: now,
      }),
    );

    return {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(now.getTime() / 1000),
    };
  }

  private async requireClientAndRedirect(clientId: string, redirectUri: string) {
    const [client] = await this.dbScope.system().query((tx) =>
      tx.select().from(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).limit(1),
    );
    if (!client) {
      throw new HttpError(400, "Unknown OAuth client_id");
    }
    const validatedRedirect = validateOAuthRedirectUri(redirectUri);
    if (!client.redirectUris.includes(validatedRedirect)) {
      throw new HttpError(400, "redirect_uri does not match registered client redirect URIs");
    }
    return { client, redirectUri: validatedRedirect };
  }

  async getAuthorizeContext(
    params: URLSearchParams,
    controlPlaneUrl: string,
  ): Promise<McpOAuthAuthorizeContextResponse> {
    const clientId = params.get("client_id")?.trim() ?? "";
    const redirectUriRaw = params.get("redirect_uri")?.trim() ?? "";
    const responseType = params.get("response_type")?.trim() ?? "";
    const codeChallenge = params.get("code_challenge")?.trim() ?? "";
    const codeChallengeMethod = params.get("code_challenge_method")?.trim() ?? "";
    const state = params.get("state") ?? null;
    const scope = params.get("scope")?.trim() || null;
    const resourceRaw = params.get("resource")?.trim() || undefined;

    if (!clientId || !redirectUriRaw) {
      throw new HttpError(400, "Missing client_id or redirect_uri");
    }
    if (responseType !== "code") {
      throw new HttpError(400, 'response_type must be "code"');
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      throw new HttpError(400, "PKCE code_challenge with code_challenge_method=S256 is required");
    }

    const { client, redirectUri } = await this.requireClientAndRedirect(clientId, redirectUriRaw);
    const resource = validateResourceMatchesOrigin(resourceRaw, controlPlaneUrl);

    return {
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      state,
      scope,
      resource,
      requestedRole: resolveRequestedMcpRole(scope),
    };
  }

  async approveAuthorize(input: {
    userId: string;
    orgId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    state?: string;
    resource?: string;
    role: McpTokenRole;
    projectIds?: readonly string[] | null;
    controlPlaneUrl: string;
  }): Promise<{ redirectUrl: string }> {
    const { client, redirectUri } = await this.requireClientAndRedirect(input.clientId, input.redirectUri);
    const resource = validateResourceMatchesOrigin(input.resource, input.controlPlaneUrl);
    const projectIds = normalizeProjectIds(input.projectIds);

    const membership = await this.dbScope.system().query(async (tx) => {
      const [row] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, input.orgId), eq(orgMembers.userId, input.userId)))
        .limit(1);
      return row ?? null;
    });

    if (!membership) {
      throw new HttpError(403, "You are not a member of the selected organization");
    }
    // Same rule as static tokens (routes/mcp-tokens.ts): admin-role or unrestricted (all-project)
    // access may only be granted by an organization admin or owner.
    if (!orgRoleAllowsMcpAccess(membership.role, input.role, projectIds)) {
      throw new HttpError(
        403,
        "Admin or unrestricted (all projects) MCP access requires an organization owner or admin role; select specific projects instead",
      );
    }

    if (projectIds !== null) {
      const existing = await this.dbScope.forOrg(input.orgId).query((tx) =>
        tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.orgId, input.orgId), inArray(projects.id, projectIds))),
      );
      const existingSet = new Set(existing.map((r) => r.id));
      const missing = projectIds.filter((id) => !existingSet.has(id));
      if (missing.length > 0) {
        throw new HttpError(400, `Unknown project ID(s): ${missing.join(", ")}`);
      }
    }

    const rawCode = generateOpaqueSecret("sdlc_code_", 32);
    const codeHash = hashMcpToken(rawCode);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + MCP_OAUTH_CODE_TTL_SEC * 1000);

    await this.dbScope.forOrg(input.orgId).query((tx) =>
      tx.insert(mcpOAuthCodes).values({
        codeHash,
        clientId: client.clientId,
        userId: input.userId,
        orgId: input.orgId,
        role: input.role,
        projectIds,
        redirectUri,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: input.codeChallengeMethod,
        resource,
        expiresAt,
        createdAt: now,
      }),
    );

    const target = new URL(redirectUri);
    target.searchParams.set("code", rawCode);
    if (input.state) {
      target.searchParams.set("state", input.state);
    }

    return { redirectUrl: target.toString() };
  }

  async exchangeToken(params: Record<string, string | undefined>): Promise<OAuthTokenResponse> {
    const grantType = params.grant_type?.trim();
    if (grantType === "authorization_code") {
      return this.exchangeAuthorizationCode(params);
    }
    if (grantType === "refresh_token") {
      return this.exchangeRefreshToken(params);
    }
    throw new OAuthProtocolError(
      400,
      "unsupported_grant_type",
      "grant_type must be authorization_code or refresh_token",
    );
  }

  private async exchangeAuthorizationCode(params: Record<string, string | undefined>): Promise<OAuthTokenResponse> {
    const code = params.code?.trim() ?? "";
    const clientId = params.client_id?.trim() ?? "";
    const redirectUri = params.redirect_uri?.trim() ?? "";
    const codeVerifier = params.code_verifier?.trim() ?? "";
    const resourceParam = params.resource?.trim();

    if (!code || !clientId || !redirectUri || !codeVerifier) {
      throw new OAuthProtocolError(
        400,
        "invalid_request",
        "code, client_id, redirect_uri, and code_verifier are required",
      );
    }

    if (codeVerifier.length < 43 || codeVerifier.length > 128) {
      throw new OAuthProtocolError(400, "invalid_grant", "Invalid code_verifier length");
    }

    const codeHash = hashMcpToken(code);
    const now = new Date();
    const accessToken = generateOpaqueSecret(MCP_OAUTH_ACCESS_PREFIX, 32);
    const refreshToken = generateOpaqueSecret(MCP_OAUTH_REFRESH_PREFIX, 32);
    const accessTokenExpiresAt = new Date(now.getTime() + MCP_OAUTH_ACCESS_TTL_SEC * 1000);
    const refreshTokenExpiresAt = new Date(now.getTime() + MCP_OAUTH_REFRESH_TTL_SEC * 1000);

    const role = await this.dbScope.system().transaction(async (tx) => {
      // Lock the code row so concurrent exchanges of the same code are serialized.
      const [row] = await tx
        .select()
        .from(mcpOAuthCodes)
        .where(eq(mcpOAuthCodes.codeHash, codeHash))
        .for("update")
        .limit(1);

      if (!row) {
        throw new OAuthProtocolError(400, "invalid_grant", "Invalid authorization code");
      }
      if (row.usedAt !== null) {
        throw new OAuthProtocolError(400, "invalid_grant", "Authorization code has already been used");
      }
      if (row.expiresAt.getTime() <= now.getTime()) {
        throw new OAuthProtocolError(400, "invalid_grant", "Authorization code has expired");
      }
      if (row.clientId !== clientId) {
        throw new OAuthProtocolError(400, "invalid_grant", "client_id mismatch");
      }
      if (row.redirectUri !== redirectUri) {
        throw new OAuthProtocolError(400, "invalid_grant", "redirect_uri mismatch");
      }
      if (row.resource && resourceParam && normalizeOriginUrl(row.resource) !== normalizeOriginUrl(resourceParam)) {
        throw new OAuthProtocolError(400, "invalid_target", "resource mismatch");
      }

      const expectedChallenge = computePkceS256(codeVerifier);
      if (!timingSafeEqualAscii(expectedChallenge, row.codeChallenge)) {
        throw new OAuthProtocolError(400, "invalid_grant", "PKCE code_verifier verification failed");
      }

      // The approving user must still be entitled to this access at redemption time.
      const orgRole = await findOrgRole(tx, row.orgId, row.userId);
      if (!orgRole || !orgRoleAllowsMcpAccess(orgRole, row.role, row.projectIds)) {
        throw new OAuthProtocolError(400, "invalid_grant", "Authorization is no longer valid for this organization");
      }

      // Single-use is enforced by the statement itself: only an unused, unexpired code is consumed.
      const [marked] = await tx
        .update(mcpOAuthCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(mcpOAuthCodes.codeHash, codeHash),
            isNull(mcpOAuthCodes.usedAt),
            gt(mcpOAuthCodes.expiresAt, now),
          ),
        )
        .returning({ codeHash: mcpOAuthCodes.codeHash });
      if (!marked) {
        throw new OAuthProtocolError(400, "invalid_grant", "Authorization code has already been used");
      }

      const [client] = await tx
        .select({ clientName: mcpOAuthClients.clientName })
        .from(mcpOAuthClients)
        .where(eq(mcpOAuthClients.clientId, row.clientId))
        .limit(1);

      await tx.insert(mcpOAuthGrants).values({
        orgId: row.orgId,
        userId: row.userId,
        clientId: row.clientId,
        clientName: client?.clientName ?? "MCP Client",
        role: row.role,
        projectIds: row.projectIds,
        accessTokenHash: hashMcpToken(accessToken),
        accessTokenExpiresAt,
        refreshTokenHash: hashMcpToken(refreshToken),
        refreshTokenExpiresAt,
        createdAt: now,
      });

      return row.role;
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: MCP_OAUTH_ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope: `mcp:${role}`,
    };
  }

  private async exchangeRefreshToken(params: Record<string, string | undefined>): Promise<OAuthTokenResponse> {
    const rawRefresh = params.refresh_token?.trim() ?? "";
    const clientId = params.client_id?.trim() ?? "";
    if (!rawRefresh) {
      throw new OAuthProtocolError(400, "invalid_request", "refresh_token is required");
    }
    // Public clients have no secret, so the refresh token is bound to the client it was issued to.
    if (!clientId) {
      throw new OAuthProtocolError(400, "invalid_request", "client_id is required");
    }

    const presentedHash = hashMcpToken(rawRefresh);
    const now = new Date();
    const newAccessToken = generateOpaqueSecret(MCP_OAUTH_ACCESS_PREFIX, 32);
    const newRefreshToken = generateOpaqueSecret(MCP_OAUTH_REFRESH_PREFIX, 32);
    const accessTokenExpiresAt = new Date(now.getTime() + MCP_OAUTH_ACCESS_TTL_SEC * 1000);
    const refreshTokenExpiresAt = new Date(now.getTime() + MCP_OAUTH_REFRESH_TTL_SEC * 1000);

    const txOutcome = await this.dbScope.system().transaction(async (tx) => {
      // Lock the grant row: a concurrent refresh with the same token waits here, then no longer
      // matches `refresh_token_hash` and falls through to the replay branch below.
      const [grant] = await tx
        .select()
        .from(mcpOAuthGrants)
        .where(eq(mcpOAuthGrants.refreshTokenHash, presentedHash))
        .for("update")
        .limit(1);

      if (!grant) {
        const [replayed] = await tx
          .select()
          .from(mcpOAuthGrants)
          .where(eq(mcpOAuthGrants.previousRefreshTokenHash, presentedHash))
          .limit(1);
        if (replayed && replayed.revokedAt === null) {
          await tx
            .update(mcpOAuthGrants)
            .set({ revokedAt: now })
            .where(eq(mcpOAuthGrants.id, replayed.id));
        }
        return { ok: false as const, reason: "rotated" as const };
      }

      if (grant.revokedAt !== null) {
        throw new OAuthProtocolError(400, "invalid_grant", "OAuth grant has been revoked");
      }
      if (grant.refreshTokenExpiresAt.getTime() <= now.getTime()) {
        throw new OAuthProtocolError(400, "invalid_grant", "refresh_token has expired");
      }
      if (grant.clientId !== clientId) {
        throw new OAuthProtocolError(400, "invalid_grant", "client_id mismatch");
      }

      // The granting user must still be a member whose role covers this grant; otherwise the grant
      // is revoked (committed) rather than renewed.
      const orgRole = await findOrgRole(tx, grant.orgId, grant.userId);
      if (!orgRole || !orgRoleAllowsMcpAccess(orgRole, grant.role, grant.projectIds)) {
        await tx.update(mcpOAuthGrants).set({ revokedAt: now }).where(eq(mcpOAuthGrants.id, grant.id));
        return { ok: false as const, reason: "membership" as const };
      }

      // Conditional rotation: succeeds for exactly one presenter of this refresh token.
      const [rotated] = await tx
        .update(mcpOAuthGrants)
        .set({
          accessTokenHash: hashMcpToken(newAccessToken),
          accessTokenExpiresAt,
          refreshTokenHash: hashMcpToken(newRefreshToken),
          refreshTokenExpiresAt,
          previousRefreshTokenHash: presentedHash,
          lastUsedAt: now,
        })
        .where(
          and(
            eq(mcpOAuthGrants.id, grant.id),
            eq(mcpOAuthGrants.refreshTokenHash, presentedHash),
            isNull(mcpOAuthGrants.revokedAt),
          ),
        )
        .returning({ id: mcpOAuthGrants.id });
      if (!rotated) {
        return { ok: false as const, reason: "rotated" as const };
      }

      return { ok: true as const, role: grant.role };
    });

    if (!txOutcome.ok) {
      throw new OAuthProtocolError(
        400,
        "invalid_grant",
        txOutcome.reason === "membership"
          ? "OAuth grant is no longer valid for this organization"
          : "Invalid or rotated refresh_token",
      );
    }

    return {
      access_token: newAccessToken,
      token_type: "Bearer",
      expires_in: MCP_OAUTH_ACCESS_TTL_SEC,
      refresh_token: newRefreshToken,
      scope: `mcp:${txOutcome.role}`,
    };
  }

  async revokeToken(rawToken: string): Promise<void> {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    const tokenHash = hashMcpToken(trimmed);
    const now = new Date();

    await this.dbScope.system().transaction(async (tx) => {
      const [byAccess] = await tx
        .select({ id: mcpOAuthGrants.id })
        .from(mcpOAuthGrants)
        .where(eq(mcpOAuthGrants.accessTokenHash, tokenHash))
        .limit(1);
      if (byAccess) {
        await tx.update(mcpOAuthGrants).set({ revokedAt: now }).where(eq(mcpOAuthGrants.id, byAccess.id));
        return;
      }

      const [byRefresh] = await tx
        .select({ id: mcpOAuthGrants.id })
        .from(mcpOAuthGrants)
        .where(eq(mcpOAuthGrants.refreshTokenHash, tokenHash))
        .limit(1);
      if (byRefresh) {
        await tx.update(mcpOAuthGrants).set({ revokedAt: now }).where(eq(mcpOAuthGrants.id, byRefresh.id));
      }
    });
  }

  async authenticateAccessToken(rawToken: string): Promise<AuthenticatedMcpToken | null> {
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith(MCP_OAUTH_ACCESS_PREFIX) || trimmed.length <= MCP_OAUTH_ACCESS_PREFIX.length) {
      return null;
    }

    const tokenHash = hashMcpToken(trimmed);
    const found = await this.dbScope.system().query(async (tx) => {
      const [row] = await tx
        .select()
        .from(mcpOAuthGrants)
        .where(eq(mcpOAuthGrants.accessTokenHash, tokenHash))
        .limit(1);
      if (!row) return null;
      return { grant: row, orgRole: await findOrgRole(tx, row.orgId, row.userId) };
    });
    if (!found) return null;
    const { grant, orgRole } = found;

    const nowMs = Date.now();
    if (grant.revokedAt !== null || grant.accessTokenExpiresAt.getTime() <= nowMs) {
      return null;
    }
    // The granting user must still be a member whose current role covers this grant.
    if (!orgRole || !orgRoleAllowsMcpAccess(orgRole, grant.role, grant.projectIds)) {
      return null;
    }

    if (!grant.lastUsedAt || nowMs - grant.lastUsedAt.getTime() > LAST_USED_TOUCH_INTERVAL_MS) {
      void this.dbScope
        .system()
        .query((tx) =>
          tx
            .update(mcpOAuthGrants)
            .set({ lastUsedAt: new Date(nowMs) })
            .where(eq(mcpOAuthGrants.id, grant.id)),
        )
        .catch(() => undefined);
    }

    return {
      id: grant.id,
      orgId: grant.orgId,
      name: `OAuth: ${grant.clientName}`,
      tokenPrefix: trimmed.slice(0, MCP_OAUTH_ACCESS_PREFIX.length + 8),
      role: grant.role,
      projectIds: grant.projectIds,
      expiresAt: grant.accessTokenExpiresAt,
    };
  }

  async listGrants(orgId: string): Promise<McpOAuthGrantDto[]> {
    const rows = await this.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(mcpOAuthGrants)
        .where(eq(mcpOAuthGrants.orgId, orgId))
        .orderBy(desc(mcpOAuthGrants.createdAt)),
    );
    return rows.map(toGrantDto);
  }

  async revokeGrant(orgId: string, grantId: string): Promise<{ ok: true }> {
    if (!isUuid(grantId)) {
      throw new HttpError(404, "OAuth grant not found");
    }
    const [updated] = await this.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(mcpOAuthGrants)
        .set({ revokedAt: new Date() })
        .where(and(eq(mcpOAuthGrants.id, grantId), eq(mcpOAuthGrants.orgId, orgId)))
        .returning({ id: mcpOAuthGrants.id }),
    );
    if (!updated) {
      throw new HttpError(404, "OAuth grant not found");
    }
    return { ok: true };
  }
}

export function createOAuthWellKnownRouter(opts: { controlPlaneUrl: string }): Hono {
  const r = new Hono();
  const origin = normalizeOriginUrl(opts.controlPlaneUrl);

  const protectedResourcePayload = {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:read", "mcp:write", "mcp:admin"],
  };

  r.get("/oauth-protected-resource", (c) => c.json(protectedResourcePayload));
  r.get("/oauth-protected-resource/*", (c) => c.json(protectedResourcePayload));

  r.get("/oauth-authorization-server", (c) =>
    c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      revocation_endpoint: `${origin}/api/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["mcp:read", "mcp:write", "mcp:admin"],
    }),
  );

  return r;
}

async function parseTokenOrFormBody(request: Request): Promise<Record<string, string | undefined>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  const raw = await request.text();
  if (!raw.trim()) return {};

  if (contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new OAuthProtocolError(400, "invalid_request", "Malformed JSON body");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OAuthProtocolError(400, "invalid_request", "JSON body must be an object");
    }
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }

  const params = new URLSearchParams(raw);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export function createOAuthPublicHandlers(opts: { oauthStore: McpOAuthStore }) {
  const handleRegister = async (c: import("hono").Context) => {
    try {
      const raw = await c.req.text();
      let parsed: unknown = {};
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new OAuthProtocolError(400, "invalid_client_metadata", "Request body must be valid JSON");
        }
      }
      const client = await opts.oauthStore.registerClient(parsed);
      return c.json(client, 201);
    } catch (err) {
      if (err instanceof OAuthProtocolError) {
        return c.json({ error: err.errorCode, error_description: err.errorDescription }, err.status);
      }
      throw err;
    }
  };

  const handleToken = async (c: import("hono").Context) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    try {
      const body = await parseTokenOrFormBody(c.req.raw);
      const token = await opts.oauthStore.exchangeToken(body);
      return c.json(token, 200);
    } catch (err) {
      if (err instanceof OAuthProtocolError) {
        return c.json({ error: err.errorCode, error_description: err.errorDescription }, err.status);
      }
      throw err;
    }
  };

  const handleRevoke = async (c: import("hono").Context) => {
    try {
      const body = await parseTokenOrFormBody(c.req.raw);
      const token = body.token?.trim() ?? "";
      if (token) {
        await opts.oauthStore.revokeToken(token);
      }
      return c.json({ ok: true }, 200);
    } catch (err) {
      if (err instanceof OAuthProtocolError) {
        return c.json({ error: err.errorCode, error_description: err.errorDescription }, err.status);
      }
      throw err;
    }
  };

  return { handleRegister, handleToken, handleRevoke };
}

export function createOAuthProtectedRouter(opts: {
  oauthStore: McpOAuthStore;
  controlPlaneUrl: string;
}): Hono {
  const r = new Hono();

  r.get("/authorize/context", async (c) => {
    getAuth(c); // Browser-only consent flow: API tokens are rejected.
    const url = new URL(c.req.url);
    const context = await opts.oauthStore.getAuthorizeContext(url.searchParams, opts.controlPlaneUrl);
    return c.json(context);
  });

  r.post("/authorize/approve", async (c) => {
    const auth = getAuth(c); // Rejects API tokens: consent must come from a signed-in browser session.
    const raw = await c.req.text();
    let body: unknown = {};
    try {
      body = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new HttpError(400, "Body must be valid JSON");
    }
    const parsed = McpOAuthApproveInputSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpError(
        400,
        parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
      );
    }

    const result = await opts.oauthStore.approveAuthorize({
      userId: auth.user.id,
      orgId: parsed.data.orgId,
      clientId: parsed.data.clientId,
      redirectUri: parsed.data.redirectUri,
      codeChallenge: parsed.data.codeChallenge,
      codeChallengeMethod: parsed.data.codeChallengeMethod,
      state: parsed.data.state,
      resource: parsed.data.resource,
      role: parsed.data.role,
      projectIds: parsed.data.projectIds,
      controlPlaneUrl: opts.controlPlaneUrl,
    });
    return c.json(result);
  });

  r.get("/grants", async (c) => {
    const auth = getAuth(c);
    const grants = await opts.oauthStore.listGrants(auth.orgId);
    return c.json({ grants });
  });

  r.delete("/grants/:id", async (c) => {
    const auth = getAuth(c);
    if (ROLE_RANK[auth.role] < ROLE_RANK.admin) {
      throw new HttpError(403, "Revoking OAuth grants requires organization admin permissions");
    }
    return c.json(await opts.oauthStore.revokeGrant(auth.orgId, c.req.param("id")));
  });

  return r;
}

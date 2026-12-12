import crypto from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { CreateMcpTokenInput, McpTokenDto, McpTokenRole, OrgMemberRole } from "@sdlc-ai/shared";
import { mcpOAuthCodes, mcpOAuthGrants, mcpTokens, orgMembers, projects, type McpTokenRow } from "../db/schema.js";
import type { DbScope, DbTx } from "../db/tenant.js";
import { HttpError } from "../errors.js";

export const MCP_TOKEN_PREFIX = "sdlc_mcp_";
export const MCP_OAUTH_TOKEN_PREFIX = "sdlc_oa_";
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export interface OAuthAccessTokenAuthenticator {
  authenticateAccessToken(rawToken: string): Promise<AuthenticatedMcpToken | null>;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

const ROLE_RANK: Record<McpTokenRole, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

export interface AuthenticatedMcpToken {
  id: string;
  orgId: string;
  name: string;
  tokenPrefix: string;
  role: McpTokenRole;
  projectIds: string[] | null;
  expiresAt: Date | null;
}

export interface McpTokenStore {
  listTokens(orgId: string): Promise<McpTokenDto[]>;
  /** `createdByUserId` ties the token to the issuing member: it stops working when they leave the org. */
  createToken(
    orgId: string,
    input: CreateMcpTokenInput,
    createdByUserId?: string | null,
  ): Promise<{ token: McpTokenDto; rawToken: string }>;
  revokeToken(orgId: string, id: string): Promise<McpTokenDto>;
  deleteToken(orgId: string, id: string): Promise<{ ok: true }>;
  authenticate(rawToken: string): Promise<AuthenticatedMcpToken | null>;
}

export function generateRawMcpToken(): string {
  return `${MCP_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashMcpToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function extractTokenPrefix(rawToken: string): string {
  return rawToken.slice(0, MCP_TOKEN_PREFIX.length + 8);
}

export function hasMcpRole(actual: McpTokenRole, required: McpTokenRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

/**
 * Whether a member holding `orgRole` may hold MCP access of the given shape. Admin-role and
 * unrestricted (all-project) access require an organization admin or owner (ADR 0008); any member
 * may hold project-scoped read/write access. Applied when access is issued AND each time it is used.
 */
export function orgRoleAllowsMcpAccess(
  orgRole: OrgMemberRole,
  role: McpTokenRole,
  projectIds: readonly string[] | null,
): boolean {
  if (role === "admin" || projectIds === null) {
    return orgRole === "owner" || orgRole === "admin";
  }
  return true;
}

/**
 * Revokes the MCP access a user issued in an organization: static tokens they created and their
 * OAuth grants (plus pending authorization codes). With `remainingRole === null` (member removed)
 * everything is revoked; otherwise (role changed) only access the new role may no longer hold.
 * Runs inside the caller's transaction so it commits atomically with the membership change.
 */
export async function revokeMemberMcpAccess(
  tx: DbTx,
  orgId: string,
  userId: string,
  remainingRole: OrgMemberRole | null,
  now: Date = new Date(),
): Promise<{ revokedTokens: number; revokedGrants: number }> {
  const exceeds = (row: { role: McpTokenRole; projectIds: string[] | null }): boolean =>
    remainingRole === null || !orgRoleAllowsMcpAccess(remainingRole, row.role, row.projectIds);

  const tokenRows = await tx
    .select({ id: mcpTokens.id, role: mcpTokens.role, projectIds: mcpTokens.projectIds })
    .from(mcpTokens)
    .where(and(eq(mcpTokens.orgId, orgId), eq(mcpTokens.createdByUserId, userId), isNull(mcpTokens.revokedAt)));
  const tokenIds = tokenRows.filter(exceeds).map((row) => row.id);
  if (tokenIds.length > 0) {
    await tx
      .update(mcpTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpTokens.orgId, orgId), inArray(mcpTokens.id, tokenIds)));
  }

  const grantRows = await tx
    .select({ id: mcpOAuthGrants.id, role: mcpOAuthGrants.role, projectIds: mcpOAuthGrants.projectIds })
    .from(mcpOAuthGrants)
    .where(
      and(eq(mcpOAuthGrants.orgId, orgId), eq(mcpOAuthGrants.userId, userId), isNull(mcpOAuthGrants.revokedAt)),
    );
  const grantIds = grantRows.filter(exceeds).map((row) => row.id);
  if (grantIds.length > 0) {
    await tx
      .update(mcpOAuthGrants)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthGrants.orgId, orgId), inArray(mcpOAuthGrants.id, grantIds)));
  }

  // Unredeemed authorization codes are re-validated against membership at exchange; dropping them
  // here just keeps a removed/demoted member from leaving redeemable codes behind.
  await tx
    .delete(mcpOAuthCodes)
    .where(and(eq(mcpOAuthCodes.orgId, orgId), eq(mcpOAuthCodes.userId, userId), isNull(mcpOAuthCodes.usedAt)));

  return { revokedTokens: tokenIds.length, revokedGrants: grantIds.length };
}

export function canAccessProject(token: AuthenticatedMcpToken, projectId: string): boolean {
  return token.projectIds === null || token.projectIds.includes(projectId);
}

export function assertMcpRole(token: AuthenticatedMcpToken, required: McpTokenRole): void {
  if (!hasMcpRole(token.role, required)) {
    throw new HttpError(403, `MCP token "${token.name}" (${token.role}) lacks required "${required}" role.`);
  }
}

export function assertProjectAccess(token: AuthenticatedMcpToken, projectId: string): void {
  if (!canAccessProject(token, projectId)) {
    throw new HttpError(403, `MCP token "${token.name}" does not have access to project ${projectId}.`);
  }
}

export function assertUnrestrictedAdmin(token: AuthenticatedMcpToken): void {
  assertMcpRole(token, "admin");
  if (token.projectIds !== null) {
    throw new HttpError(
      403,
      `MCP token "${token.name}" is scoped to specific projects; registering a new project requires an unrestricted admin token.`,
    );
  }
}

export function toMcpTokenDto(row: McpTokenRow): McpTokenDto {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    role: row.role,
    projectIds: row.projectIds,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function computeExpiryDate(expiresInDays: number | null | undefined): Date | null {
  if (expiresInDays == null) return null;
  return new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
}

export function normalizeProjectIds(projectIds: readonly string[] | null | undefined): string[] | null {
  if (!projectIds || projectIds.length === 0) return null;
  return [...new Set(projectIds)];
}

export function isTokenActive(
  row: Pick<McpTokenRow, "revokedAt" | "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  if (row.revokedAt !== null) return false;
  if (row.expiresAt !== null && row.expiresAt.getTime() <= nowMs) return false;
  return true;
}

export class DbMcpTokenStore implements McpTokenStore {
  constructor(
    private readonly dbScope: DbScope,
    private readonly oauthAuthenticator?: OAuthAccessTokenAuthenticator,
  ) {}

  async listTokens(orgId: string): Promise<McpTokenDto[]> {
    const rows = await this.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(mcpTokens)
        .where(eq(mcpTokens.orgId, orgId))
        .orderBy(desc(mcpTokens.createdAt)),
    );
    return rows.map(toMcpTokenDto);
  }

  async createToken(
    orgId: string,
    input: CreateMcpTokenInput,
    createdByUserId: string | null = null,
  ): Promise<{ token: McpTokenDto; rawToken: string }> {
    const projectIds = normalizeProjectIds(input.projectIds);
    const rawToken = generateRawMcpToken();
    const tokenHash = hashMcpToken(rawToken);
    const tokenPrefix = extractTokenPrefix(rawToken);
    const expiresAt = computeExpiryDate(input.expiresInDays);
    const now = new Date();

    const created = await this.dbScope.forOrg(orgId).transaction(async (tx) => {
      if (projectIds !== null) {
        const existing = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.orgId, orgId), inArray(projects.id, projectIds)));
        const existingSet = new Set(existing.map((r) => r.id));
        const missing = projectIds.filter((id) => !existingSet.has(id));
        if (missing.length > 0) {
          throw new HttpError(400, `Unknown project ID(s): ${missing.join(", ")}`);
        }
      }

      const [row] = await tx
        .insert(mcpTokens)
        .values({
          orgId,
          name: input.name,
          tokenPrefix,
          tokenHash,
          role: input.role,
          projectIds,
          createdByUserId,
          expiresAt,
          createdAt: now,
        })
        .returning();

      return row!;
    });

    return { token: toMcpTokenDto(created), rawToken };
  }

  async revokeToken(orgId: string, id: string): Promise<McpTokenDto> {
    if (!isUuid(id)) throw new HttpError(404, "MCP token not found");

    const row = await this.dbScope.forOrg(orgId).transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(mcpTokens)
        .where(and(eq(mcpTokens.id, id), eq(mcpTokens.orgId, orgId)))
        .limit(1);
      if (!existing) throw new HttpError(404, "MCP token not found");
      if (existing.revokedAt) return existing;

      const [updated] = await tx
        .update(mcpTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(mcpTokens.id, id), eq(mcpTokens.orgId, orgId)))
        .returning();

      return updated!;
    });

    return toMcpTokenDto(row);
  }

  async deleteToken(orgId: string, id: string): Promise<{ ok: true }> {
    if (!isUuid(id)) throw new HttpError(404, "MCP token not found");
    const [deleted] = await this.dbScope.forOrg(orgId).query((tx) =>
      tx
        .delete(mcpTokens)
        .where(and(eq(mcpTokens.id, id), eq(mcpTokens.orgId, orgId)))
        .returning({ id: mcpTokens.id }),
    );
    if (!deleted) throw new HttpError(404, "MCP token not found");
    return { ok: true };
  }

  async authenticate(rawToken: string): Promise<AuthenticatedMcpToken | null> {
    const trimmed = rawToken.trim();
    if (trimmed.startsWith(MCP_OAUTH_TOKEN_PREFIX) && this.oauthAuthenticator) {
      return this.oauthAuthenticator.authenticateAccessToken(trimmed);
    }
    if (!trimmed.startsWith(MCP_TOKEN_PREFIX) || trimmed.length <= MCP_TOKEN_PREFIX.length) {
      return null;
    }

    const tokenHash = hashMcpToken(trimmed);
    const [row] = await this.dbScope.system().query((tx) =>
      tx.select().from(mcpTokens).where(eq(mcpTokens.tokenHash, tokenHash)).limit(1),
    );
    if (!row) return null;

    const nowMs = Date.now();
    if (!isTokenActive(row, nowMs)) return null;

    // A token is only as good as its issuer's current membership: it stops authenticating once the
    // creating member is removed, or demoted below what this token's role/scope requires. Tokens
    // issued before creator tracking (NULL creator) cannot be attributed and are not checked.
    const creatorId = row.createdByUserId;
    if (creatorId) {
      const [membership] = await this.dbScope.system().query((tx) =>
        tx
          .select({ orgRole: orgMembers.role })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, row.orgId), eq(orgMembers.userId, creatorId)))
          .limit(1),
      );
      if (!membership || !orgRoleAllowsMcpAccess(membership.orgRole, row.role, row.projectIds)) {
        return null;
      }
    }

    if (!row.lastUsedAt || nowMs - row.lastUsedAt.getTime() > LAST_USED_TOUCH_INTERVAL_MS) {
      void this.dbScope
        .system()
        .query((tx) =>
          tx
            .update(mcpTokens)
            .set({ lastUsedAt: new Date(nowMs) })
            .where(eq(mcpTokens.id, row.id)),
        )
        .catch(() => undefined);
    }

    return {
      id: row.id,
      orgId: row.orgId,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
      role: row.role,
      projectIds: row.projectIds,
      expiresAt: row.expiresAt,
    };
  }
}

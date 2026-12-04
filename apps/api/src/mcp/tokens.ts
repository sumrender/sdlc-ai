import crypto from "node:crypto";
import { desc, eq, inArray } from "drizzle-orm";
import type { CreateMcpTokenInput, McpTokenDto, McpTokenRole } from "@sdlc-ai/shared";
import type { Db } from "../db/index.js";
import { mcpTokens, projects, type McpTokenRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid } from "../pipeline/tasks.js";

export const MCP_TOKEN_PREFIX = "sdlc_mcp_";
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

const ROLE_RANK: Record<McpTokenRole, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

export interface AuthenticatedMcpToken {
  id: string;
  name: string;
  tokenPrefix: string;
  role: McpTokenRole;
  projectIds: string[] | null;
  expiresAt: Date | null;
}

export interface McpTokenStore {
  listTokens(): Promise<McpTokenDto[]>;
  createToken(input: CreateMcpTokenInput): Promise<{ token: McpTokenDto; rawToken: string }>;
  revokeToken(id: string): Promise<McpTokenDto>;
  deleteToken(id: string): Promise<{ ok: true }>;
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
  constructor(private readonly db: Db) {}

  async listTokens(): Promise<McpTokenDto[]> {
    const rows = await this.db.select().from(mcpTokens).orderBy(desc(mcpTokens.createdAt));
    return rows.map(toMcpTokenDto);
  }

  async createToken(input: CreateMcpTokenInput): Promise<{ token: McpTokenDto; rawToken: string }> {
    const projectIds = normalizeProjectIds(input.projectIds);
    if (projectIds !== null) {
      const existing = await this.db
        .select({ id: projects.id })
        .from(projects)
        .where(inArray(projects.id, projectIds));
      const existingSet = new Set(existing.map((r) => r.id));
      const missing = projectIds.filter((id) => !existingSet.has(id));
      if (missing.length > 0) {
        throw new HttpError(400, `Unknown project ID(s): ${missing.join(", ")}`);
      }
    }

    const rawToken = generateRawMcpToken();
    const tokenHash = hashMcpToken(rawToken);
    const tokenPrefix = extractTokenPrefix(rawToken);
    const expiresAt = computeExpiryDate(input.expiresInDays);
    const now = new Date();

    const [created] = await this.db
      .insert(mcpTokens)
      .values({
        name: input.name,
        tokenPrefix,
        tokenHash,
        role: input.role,
        projectIds,
        expiresAt,
        createdAt: now,
      })
      .returning();

    return { token: toMcpTokenDto(created!), rawToken };
  }

  async revokeToken(id: string): Promise<McpTokenDto> {
    if (!isUuid(id)) throw new HttpError(404, "MCP token not found");
    const [existing] = await this.db.select().from(mcpTokens).where(eq(mcpTokens.id, id)).limit(1);
    if (!existing) throw new HttpError(404, "MCP token not found");
    if (existing.revokedAt) return toMcpTokenDto(existing);

    const [updated] = await this.db
      .update(mcpTokens)
      .set({ revokedAt: new Date() })
      .where(eq(mcpTokens.id, id))
      .returning();

    return toMcpTokenDto(updated!);
  }

  async deleteToken(id: string): Promise<{ ok: true }> {
    if (!isUuid(id)) throw new HttpError(404, "MCP token not found");
    const [deleted] = await this.db
      .delete(mcpTokens)
      .where(eq(mcpTokens.id, id))
      .returning({ id: mcpTokens.id });
    if (!deleted) throw new HttpError(404, "MCP token not found");
    return { ok: true };
  }

  async authenticate(rawToken: string): Promise<AuthenticatedMcpToken | null> {
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith(MCP_TOKEN_PREFIX) || trimmed.length <= MCP_TOKEN_PREFIX.length) {
      return null;
    }

    const tokenHash = hashMcpToken(trimmed);
    const [row] = await this.db.select().from(mcpTokens).where(eq(mcpTokens.tokenHash, tokenHash)).limit(1);
    if (!row) return null;

    const nowMs = Date.now();
    if (!isTokenActive(row, nowMs)) return null;

    if (!row.lastUsedAt || nowMs - row.lastUsedAt.getTime() > LAST_USED_TOUCH_INTERVAL_MS) {
      void this.db
        .update(mcpTokens)
        .set({ lastUsedAt: new Date(nowMs) })
        .where(eq(mcpTokens.id, row.id))
        .catch(() => undefined);
    }

    return {
      id: row.id,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
      role: row.role,
      projectIds: row.projectIds,
      expiresAt: row.expiresAt,
    };
  }
}

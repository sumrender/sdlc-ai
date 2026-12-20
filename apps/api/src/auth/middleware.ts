import { and, asc, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { AuthMode, McpTokenRole, OrgMemberRole } from "@sdlc-ai/shared";
import type { TenantVault } from "../crypto/vault.js";
import { orgMembers, organizations, users, type OrganizationRow, type UserRow } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { hasMcpRole, type McpTokenStore } from "../mcp/tokens.js";
import { parseCookies, resolveSession, sessionCookieName } from "./session.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ROLE_RANK: Record<OrgMemberRole, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

export interface AuthContext {
  user: UserRow;
  org: OrganizationRow;
  orgId: string;
  role: OrgMemberRole;
  sessionId: string | null;
  authMethod: "session" | "dev" | "token";
  tokenRole?: McpTokenRole;
  tokenProjectIds?: readonly string[] | null;
  verifiedEmails: readonly string[];
}

export interface UserAuthContext {
  user: UserRow;
  sessionId: string | null;
  authMethod: "session" | "dev";
  verifiedEmails: readonly string[];
}

export interface AuthMiddlewareDeps {
  dbScope: DbScope;
  vault: TenantVault;
  authMode: AuthMode;
  controlPlaneUrl: string;
  sessionTtlDays?: number;
  tokenStore?: McpTokenStore;
}

const AUTH_CONTEXT_KEY = "auth";
const USER_AUTH_CONTEXT_KEY = "userAuth";
const USER_ONLY_POST_PATH = /^(?:\/api)?\/(?:orgs\/?|invitations\/[^/]+\/accept\/?)$/;

async function findMembership(
  dbScope: DbScope,
  userId: string,
  orgId: string,
): Promise<{ org: OrganizationRow; role: OrgMemberRole } | null> {
  return dbScope.system().query(async (tx) => {
    const [row] = await tx
      .select({ org: organizations, role: orgMembers.role })
      .from(orgMembers)
      .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
      .where(and(eq(orgMembers.userId, userId), eq(orgMembers.orgId, orgId)))
      .limit(1);
    return row ?? null;
  });
}

async function findFirstMembership(
  dbScope: DbScope,
  userId: string,
): Promise<{ org: OrganizationRow; role: OrgMemberRole } | null> {
  return dbScope.system().query(async (tx) => {
    const [row] = await tx
      .select({ org: organizations, role: orgMembers.role })
      .from(orgMembers)
      .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
      .where(eq(orgMembers.userId, userId))
      .orderBy(asc(orgMembers.createdAt))
      .limit(1);
    return row ?? null;
  });
}

async function ensureDevUserAndOrg(
  dbScope: DbScope,
  vault: TenantVault,
): Promise<{ user: UserRow; org: OrganizationRow; role: OrgMemberRole }> {
  const existing = await dbScope.system().query(async (tx) => {
    const [user] = await tx
      .select()
      .from(users)
      .where(eq(users.githubId, "dev-local"))
      .limit(1);
    const [org] = await tx
      .select()
      .from(organizations)
      .where(eq(organizations.slug, "default"))
      .limit(1);
    if (!user || !org) return null;
    const [member] = await tx
      .select()
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, user.id)))
      .limit(1);
    if (!member) return null;
    return { user, org, role: member.role };
  });

  if (existing) {
    return existing;
  }

  const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
  const now = new Date();

  return dbScope.system().transaction(async (tx) => {
    await tx
      .insert(users)
      .values({
        githubId: "dev-local",
        githubLogin: "dev",
        name: "Local Developer",
        email: "dev@local.invalid",
        verifiedEmails: ["dev@local.invalid"],
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: users.githubId });

    const [user] = await tx
      .select()
      .from(users)
      .where(eq(users.githubId, "dev-local"))
      .limit(1);
    if (!user) {
      throw new Error("Failed to ensure dev user");
    }

    await tx
      .insert(organizations)
      .values({
        slug: "default",
        name: "Default Organization",
        isPersonal: false,
        encryptedDek,
        dekVersion,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: organizations.slug });

    const [org] = await tx
      .select()
      .from(organizations)
      .where(eq(organizations.slug, "default"))
      .limit(1);
    if (!org) {
      throw new Error("Failed to ensure default organization");
    }

    await tx
      .insert(orgMembers)
      .values({
        orgId: org.id,
        userId: user.id,
        role: "owner",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] });

    const [member] = await tx
      .select()
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, user.id)))
      .limit(1);
    if (!member) {
      throw new Error("Failed to ensure dev membership");
    }

    return { user, org, role: member.role };
  });
}

function requestedOrgIdFromContext(c: Context): string | undefined {
  const header = c.req.header("x-org-id")?.trim();
  const query = c.req.query("orgId")?.trim();
  const raw = header || query || undefined;
  if (raw !== undefined && !UUID_RE.test(raw)) {
    throw new HttpError(400, "Invalid organization ID");
  }
  return raw;
}

function verifiedEmailsForUser(user: UserRow): readonly string[] {
  if (!Array.isArray(user.verifiedEmails)) return [];
  return [...new Set(user.verifiedEmails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
}

export async function resolveRequestAuth(c: Context, deps: AuthMiddlewareDeps): Promise<AuthContext> {
  const requestedOrgId = requestedOrgIdFromContext(c);

  const authHeader = c.req.header("authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const rawBearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    const token = rawBearer && deps.tokenStore ? await deps.tokenStore.authenticate(rawBearer) : null;
    if (!token) {
      throw new HttpError(401, "Invalid or expired API bearer token");
    }
    if (requestedOrgId && requestedOrgId !== token.orgId) {
      throw new HttpError(403, "Bearer token does not have access to this organization");
    }
    const org = await deps.dbScope.forOrg(token.orgId).query(async (tx) => {
      const [row] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, token.orgId))
        .limit(1);
      return row ?? null;
    });
    if (!org) {
      throw new HttpError(401, "Organization for bearer token not found");
    }
    const now = new Date();
    const syntheticUser: UserRow = {
      id: token.id,
      githubId: `mcp-token:${token.id}`,
      githubLogin: `token:${token.name}`,
      name: token.name,
      email: null,
      verifiedEmails: [],
      avatarUrl: null,
      createdAt: now,
      updatedAt: now,
    };
    // A token never carries an organization role above "member": its privileges are expressed only by
    // `tokenRole` + `tokenProjectIds`, which routes must opt into via `getApiAuth` / `assertApiAccess`.
    return {
      user: syntheticUser,
      org,
      orgId: org.id,
      role: "member",
      sessionId: null,
      authMethod: "token",
      tokenRole: token.role,
      tokenProjectIds: token.projectIds,
      verifiedEmails: [],
    };
  }

  const cookieName = sessionCookieName(deps.controlPlaneUrl);
  const cookies = parseCookies(c.req.header("cookie"));
  const rawToken = cookies.get(cookieName);

  if (rawToken) {
    const resolved = await resolveSession(deps.dbScope, rawToken, {
      ttlDays: deps.sessionTtlDays,
    });
    if (resolved) {
      const { session, user } = resolved;
      let target: { org: OrganizationRow; role: OrgMemberRole } | null = null;

      if (requestedOrgId) {
        target = await findMembership(deps.dbScope, user.id, requestedOrgId);
        if (!target) {
          throw new HttpError(403, "You do not have access to this organization");
        }
      } else {
        if (session.activeOrgId) {
          target = await findMembership(deps.dbScope, user.id, session.activeOrgId);
        }
        if (!target) {
          target = await findFirstMembership(deps.dbScope, user.id);
        }
        if (!target) {
          throw new HttpError(403, "User does not belong to any organization");
        }
      }

      return {
        user,
        org: target.org,
        orgId: target.org.id,
        role: target.role,
        sessionId: session.id,
        authMethod: "session",
        verifiedEmails: verifiedEmailsForUser(user),
      };
    }

    if (deps.authMode === "required") {
      throw new HttpError(401, "Authentication required");
    }
  }

  if (deps.authMode === "dev") {
    const dev = await ensureDevUserAndOrg(deps.dbScope, deps.vault);
    let targetOrg = dev.org;
    let targetRole = dev.role;

    if (requestedOrgId && requestedOrgId !== dev.org.id) {
      const membership = await findMembership(deps.dbScope, dev.user.id, requestedOrgId);
      if (!membership) {
        throw new HttpError(403, "You do not have access to this organization");
      }
      targetOrg = membership.org;
      targetRole = membership.role;
    }

    return {
      user: dev.user,
      org: targetOrg,
      orgId: targetOrg.id,
      role: targetRole,
      sessionId: null,
      authMethod: "dev",
      verifiedEmails: verifiedEmailsForUser(dev.user),
    };
  }

  throw new HttpError(401, "Authentication required");
}

/** Token-authenticated requests whose handler declared a required token role via `getApiAuth`. */
const tokenAccessDeclared = new WeakSet<AuthContext>();
/** Project-scoped token requests whose handler consulted the token's project scope. */
const tokenScopeEnforced = new WeakSet<AuthContext>();

const TOKEN_NOT_ALLOWED_MESSAGE =
  "This endpoint is not available to API tokens; sign in via the browser.";

export function isProjectScopedToken(auth: AuthContext): boolean {
  return auth.authMethod === "token" && auth.tokenProjectIds !== null && auth.tokenProjectIds !== undefined;
}

export async function resolveUserOnlyAuth(
  c: Context,
  deps: AuthMiddlewareDeps,
): Promise<UserAuthContext> {
  const authHeader = c.req.header("authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    throw new HttpError(403, TOKEN_NOT_ALLOWED_MESSAGE);
  }

  const cookieName = sessionCookieName(deps.controlPlaneUrl);
  const cookies = parseCookies(c.req.header("cookie"));
  const rawToken = cookies.get(cookieName);

  if (rawToken) {
    const resolved = await resolveSession(deps.dbScope, rawToken, {
      ttlDays: deps.sessionTtlDays,
    });
    if (resolved) {
      return {
        user: resolved.user,
        sessionId: resolved.session.id,
        authMethod: "session",
        verifiedEmails: verifiedEmailsForUser(resolved.user),
      };
    }

    if (deps.authMode === "required") {
      throw new HttpError(401, "Authentication required");
    }
  }

  if (deps.authMode === "dev") {
    const dev = await ensureDevUserAndOrg(deps.dbScope, deps.vault);
    return {
      user: dev.user,
      sessionId: null,
      authMethod: "dev",
      verifiedEmails: verifiedEmailsForUser(dev.user),
    };
  }

  throw new HttpError(401, "Authentication required");
}

function isUserOnlyBootstrapRequest(c: Context): boolean {
  return c.req.method.toUpperCase() === "POST" && USER_ONLY_POST_PATH.test(c.req.path);
}

export function createUserOnlyAuthMiddleware(deps: AuthMiddlewareDeps): MiddlewareHandler {
  return async (c, next) => {
    if (c.get(USER_AUTH_CONTEXT_KEY)) {
      await next();
      return;
    }
    const existingAuth = c.get(AUTH_CONTEXT_KEY) as AuthContext | undefined;
    if (existingAuth) {
      if (existingAuth.authMethod === "token") {
        throw new HttpError(403, TOKEN_NOT_ALLOWED_MESSAGE);
      }
      const userAuth: UserAuthContext = {
        user: existingAuth.user,
        sessionId: existingAuth.sessionId,
        authMethod: existingAuth.authMethod,
        verifiedEmails: existingAuth.verifiedEmails,
      };
      c.set(USER_AUTH_CONTEXT_KEY, userAuth);
      await next();
      return;
    }
    const userAuth = await resolveUserOnlyAuth(c, deps);
    c.set(USER_AUTH_CONTEXT_KEY, userAuth);
    await next();
  };
}

export function createAuthMiddleware(deps: AuthMiddlewareDeps): MiddlewareHandler {
  return async (c, next) => {
    if (c.get(AUTH_CONTEXT_KEY)) {
      await next();
      return;
    }
    if (isUserOnlyBootstrapRequest(c)) {
      if (!c.get(USER_AUTH_CONTEXT_KEY)) {
        const userAuth = await resolveUserOnlyAuth(c, deps);
        c.set(USER_AUTH_CONTEXT_KEY, userAuth);
      }
      await next();
      return;
    }
    const auth = await resolveRequestAuth(c, deps);
    c.set(AUTH_CONTEXT_KEY, auth);
    await next();

    // Fail-closed backstop for token auth: a handler that produced a successful response without
    // declaring a token role (`getApiAuth`), or without consulting the project scope of a
    // project-scoped token, must not leak its response.
    if (auth.authMethod === "token" && c.res.status < 400) {
      if (!tokenAccessDeclared.has(auth)) {
        throw new HttpError(403, TOKEN_NOT_ALLOWED_MESSAGE);
      }
      if (isProjectScopedToken(auth) && !tokenScopeEnforced.has(auth)) {
        throw new HttpError(403, "API token is scoped to specific projects and cannot access this endpoint");
      }
    }
  };
}

function readAuth(c: Context): AuthContext {
  const auth = c.get(AUTH_CONTEXT_KEY) as AuthContext | undefined;
  if (!auth) {
    throw new HttpError(401, "Authentication required");
  }
  return auth;
}

/**
 * Returns the authenticated browser user without requiring an active organization membership.
 * Intended for bootstrap endpoints (`POST /orgs`, `POST /invitations/:token/accept`) that must
 * remain reachable when a signed-in user belongs to zero organizations.
 */
export function getUserAuth(c: Context): UserAuthContext {
  const userAuth = c.get(USER_AUTH_CONTEXT_KEY) as UserAuthContext | undefined;
  if (userAuth) {
    return userAuth;
  }
  const auth = readAuth(c);
  if (auth.authMethod === "token") {
    throw new HttpError(403, TOKEN_NOT_ALLOWED_MESSAGE);
  }
  return {
    user: auth.user,
    sessionId: auth.sessionId,
    authMethod: auth.authMethod,
    verifiedEmails: auth.verifiedEmails,
  };
}

/**
 * Returns the request's auth context for browser (session / dev) callers only.
 *
 * API tokens (`sdlc_mcp_*`, `sdlc_oa_*`) are rejected with 403: token access is default-deny and a
 * route must opt in explicitly with `getApiAuth(c, requiredTokenRole)`.
 */
export function getAuth(c: Context): AuthContext {
  const auth = readAuth(c);
  if (auth.authMethod === "token") {
    throw new HttpError(403, TOKEN_NOT_ALLOWED_MESSAGE);
  }
  return auth;
}

/**
 * Returns the auth context for a route that is also available to API tokens, enforcing the token's
 * role. Callers must additionally enforce project scope with `assertApiAccess(auth, role, projectId)`
 * (single resource), `tokenProjectScope(auth)` (list filtering) or `assertOrgWideToken(auth)`;
 * otherwise project-scoped tokens are denied by the auth middleware.
 */
export function getApiAuth(c: Context, requiredTokenRole: McpTokenRole): AuthContext {
  const auth = readAuth(c);
  if (auth.authMethod !== "token") return auth;
  const actualRole = auth.tokenRole ?? "read";
  if (!hasMcpRole(actualRole, requiredTokenRole)) {
    throw new HttpError(403, `API token lacks required "${requiredTokenRole}" role`);
  }
  tokenAccessDeclared.add(auth);
  return auth;
}

export function hasOrgRole(actual: OrgMemberRole, minimum: OrgMemberRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[minimum];
}

/** Enforces the token's role and, when `projectId` is given, its project scope. No-op for browser auth. */
export function assertApiAccess(auth: AuthContext, requiredRole: McpTokenRole, projectId?: string): void {
  if (auth.authMethod !== "token") return;
  const actualRole = auth.tokenRole ?? "read";
  if (!hasMcpRole(actualRole, requiredRole)) {
    throw new HttpError(403, `API token lacks required "${requiredRole}" role`);
  }
  if (projectId === undefined) return;
  if (isProjectScopedToken(auth) && !auth.tokenProjectIds?.includes(projectId)) {
    throw new HttpError(403, `API token does not have access to project ${projectId}`);
  }
  tokenScopeEnforced.add(auth);
}

/**
 * Project IDs a list/stream response must be restricted to, or `null` when unrestricted
 * (browser auth or an org-wide token). Calling this records that the scope was consulted.
 */
export function tokenProjectScope(auth: AuthContext): readonly string[] | null {
  if (!isProjectScopedToken(auth)) return null;
  tokenScopeEnforced.add(auth);
  return auth.tokenProjectIds ?? [];
}

/** Rejects project-scoped tokens on organization-wide actions (e.g. creating a project). */
export function assertOrgWideToken(auth: AuthContext): void {
  if (isProjectScopedToken(auth)) {
    throw new HttpError(403, "API token is scoped to specific projects; this action requires an unrestricted token");
  }
}

export function requireOrgRole(minRole: OrgMemberRole): MiddlewareHandler {
  return async (c, next) => {
    const auth = getAuth(c);
    if (!hasOrgRole(auth.role, minRole)) {
      throw new HttpError(403, `Requires ${minRole} role or higher`);
    }
    await next();
  };
}

/**
 * Resolves membership and enforces `minRole` for an explicit `:orgId` route parameter,
 * preventing cross-org privilege confusion when `X-Org-Id` / `activeOrgId` differs from `:orgId`.
 */
export async function requireOrgParamAccess(
  c: Context,
  dbScope: DbScope,
  minRole: OrgMemberRole,
): Promise<{ auth: AuthContext; org: OrganizationRow; role: OrgMemberRole }> {
  const auth = getAuth(c);
  const orgId = c.req.param("orgId")?.trim() ?? "";
  if (!UUID_RE.test(orgId)) {
    throw new HttpError(400, "Invalid organization ID");
  }

  let org = auth.org;
  let role = auth.role;

  if (orgId !== auth.orgId) {
    const membership = await findMembership(dbScope, auth.user.id, orgId);
    if (!membership) {
      throw new HttpError(403, "You do not have access to this organization");
    }
    org = membership.org;
    role = membership.role;
  }

  if (!hasOrgRole(role, minRole)) {
    throw new HttpError(403, `Requires ${minRole} role or higher`);
  }

  return { auth, org, role };
}

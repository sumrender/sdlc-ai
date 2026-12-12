import { timingSafeEqual } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  AuthMeResponseSchema,
  DevLoginSchema,
  SwitchOrgSchema,
  slugifyOrg,
  type AuthMeResponse,
  type AuthMode,
  type OrgMemberRole,
  type OrganizationSummary,
} from "@sdlc-ai/shared";
import {
  buildGitHubAuthorizeUrl,
  exchangeCodeForToken,
  fetchGitHubProfile,
  upsertUserAndPersonalOrg,
} from "../auth/github-oauth.js";
import { createAuthMiddleware, getAuth, type AuthContext } from "../auth/middleware.js";
import {
  buildCookieHeader,
  createSession,
  generateOpaqueToken,
  oauthStateCookieName,
  parseCookies,
  revokeAllUserSessions,
  revokeSession,
  sanitizeReturnTo,
  sessionCookieName,
  signStateToken,
  updateSessionActiveOrg,
  verifyStateToken,
} from "../auth/session.js";
import type { TenantVault } from "../crypto/vault.js";
import { orgMembers, organizations, users, type OrganizationRow, type UserRow } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { parseBody } from "./body.js";

export interface AuthRoutesDeps {
  dbScope: DbScope;
  vault: TenantVault;
  authMode: AuthMode;
  controlPlaneUrl: string;
  sessionTtlDays: number;
  stateSecret: string | Buffer;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  githubAppEnabled: boolean;
  fetchFn?: typeof fetch;
}

function toOrgSummary(org: OrganizationRow, role: OrgMemberRole): OrganizationSummary {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    isPersonal: org.isPersonal,
    role,
    maxConcurrentTasks: org.maxConcurrentTasks,
    createdAt: org.createdAt.toISOString(),
  };
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function listUserOrgSummaries(dbScope: DbScope, userId: string): Promise<OrganizationSummary[]> {
  const rows = await dbScope.system().query(async (tx) => {
    return tx
      .select({ org: organizations, role: orgMembers.role })
      .from(orgMembers)
      .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
      .where(eq(orgMembers.userId, userId))
      .orderBy(asc(orgMembers.createdAt));
  });
  return rows.map((row) => toOrgSummary(row.org, row.role));
}

async function buildAuthMe(
  deps: AuthRoutesDeps,
  user: UserRow,
  activeOrg: OrganizationRow,
  activeRole: OrgMemberRole,
): Promise<AuthMeResponse> {
  const orgs = await listUserOrgSummaries(deps.dbScope, user.id);
  const activeSummary = toOrgSummary(activeOrg, activeRole);
  return AuthMeResponseSchema.parse({
    user: {
      id: user.id,
      githubLogin: user.githubLogin,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
    },
    activeOrg: activeSummary,
    orgs,
    authMode: deps.authMode,
    githubOAuthEnabled: Boolean(deps.githubOAuthClientId && deps.githubOAuthClientSecret),
    githubAppEnabled: deps.githubAppEnabled,
  });
}

export function authRoutes(deps: AuthRoutesDeps): Hono {
  const r = new Hono();
  const https = deps.controlPlaneUrl.startsWith("https://");
  const sessCookie = sessionCookieName(deps.controlPlaneUrl);
  const stateCookie = oauthStateCookieName(deps.controlPlaneUrl);

  const requireAuth = createAuthMiddleware({
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode: deps.authMode,
    controlPlaneUrl: deps.controlPlaneUrl,
    sessionTtlDays: deps.sessionTtlDays,
  });

  r.get("/auth/me", requireAuth, async (c) => {
    const auth: AuthContext = getAuth(c);
    return c.json(await buildAuthMe(deps, auth.user, auth.org, auth.role));
  });

  r.get("/auth/github", (c) => {
    if (!deps.githubOAuthClientId || !deps.githubOAuthClientSecret) {
      throw new HttpError(503, "GitHub OAuth is not configured");
    }
    const returnTo = sanitizeReturnTo(c.req.query("returnTo"));
    const state = signStateToken(
      { nonce: generateOpaqueToken(), returnTo },
      deps.stateSecret,
      600,
    );
    const redirectUri = `${deps.controlPlaneUrl.replace(/\/+$/, "")}/api/auth/github/callback`;
    const authorizeUrl = buildGitHubAuthorizeUrl({
      clientId: deps.githubOAuthClientId,
      redirectUri,
      state,
    });

    c.header("Set-Cookie", buildCookieHeader(stateCookie, state, { maxAgeSec: 600, https }));
    return c.redirect(authorizeUrl, 302);
  });

  r.get("/auth/github/callback", async (c) => {
    if (!deps.githubOAuthClientId || !deps.githubOAuthClientSecret) {
      throw new HttpError(503, "GitHub OAuth is not configured");
    }

    const code = c.req.query("code")?.trim();
    const state = c.req.query("state")?.trim();
    const cookies = parseCookies(c.req.header("cookie"));
    const cookieState = cookies.get(stateCookie);

    c.header("Set-Cookie", buildCookieHeader(stateCookie, "", { maxAgeSec: 0, https }), { append: true });

    if (!cookieState || !state || !timingSafeEqualStrings(cookieState, state)) {
      throw new HttpError(403, "Invalid or mismatched OAuth state");
    }

    const verifiedState = verifyStateToken<{ returnTo?: string }>(state, deps.stateSecret);
    if (!verifiedState) {
      throw new HttpError(403, "Invalid or expired OAuth state");
    }

    if (!code) {
      throw new HttpError(400, "Missing OAuth authorization code");
    }

    const redirectUri = `${deps.controlPlaneUrl.replace(/\/+$/, "")}/api/auth/github/callback`;
    const accessToken = await exchangeCodeForToken({
      clientId: deps.githubOAuthClientId,
      clientSecret: deps.githubOAuthClientSecret,
      code,
      redirectUri,
      fetchFn: deps.fetchFn,
    });

    const profile = await fetchGitHubProfile({
      accessToken,
      fetchFn: deps.fetchFn,
    });

    const { user, org } = await upsertUserAndPersonalOrg({
      profile,
      dbScope: deps.dbScope,
      vault: deps.vault,
    });

    const { rawToken } = await createSession(deps.dbScope, {
      userId: user.id,
      activeOrgId: org.id,
      userAgent: c.req.header("user-agent") ?? null,
      ipAddress: c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null,
      ttlDays: deps.sessionTtlDays,
    });

    c.header(
      "Set-Cookie",
      buildCookieHeader(sessCookie, rawToken, {
        maxAgeSec: deps.sessionTtlDays * 24 * 60 * 60,
        https,
      }),
      { append: true },
    );

    const target = sanitizeReturnTo(verifiedState.returnTo);
    return c.redirect(target, 302);
  });

  r.post("/auth/logout", async (c) => {
    const cookies = parseCookies(c.req.header("cookie"));
    const rawToken = cookies.get(sessCookie);
    if (rawToken) {
      await revokeSession(deps.dbScope, rawToken);
    }
    c.header("Set-Cookie", buildCookieHeader(sessCookie, "", { maxAgeSec: 0, https }));
    return c.json({ ok: true });
  });

  // "Sign out everywhere": revokes every session of the signed-in user, including this one.
  r.post("/auth/logout-all", requireAuth, async (c) => {
    const auth = getAuth(c);
    await revokeAllUserSessions(deps.dbScope, auth.user.id);
    c.header("Set-Cookie", buildCookieHeader(sessCookie, "", { maxAgeSec: 0, https }));
    return c.json({ ok: true });
  });

  r.post("/auth/switch-org", requireAuth, async (c) => {
    const auth = getAuth(c);
    const input = await parseBody(c.req.raw, SwitchOrgSchema);

    const membership = await deps.dbScope.system().query(async (tx) => {
      const [row] = await tx
        .select({ org: organizations, role: orgMembers.role })
        .from(orgMembers)
        .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
        .where(and(eq(orgMembers.userId, auth.user.id), eq(orgMembers.orgId, input.orgId)))
        .limit(1);
      return row ?? null;
    });

    if (!membership) {
      throw new HttpError(403, "You do not have access to this organization");
    }

    if (auth.sessionId) {
      await updateSessionActiveOrg(deps.dbScope, auth.sessionId, membership.org.id);
    }

    return c.json(await buildAuthMe(deps, auth.user, membership.org, membership.role));
  });

  if (deps.authMode === "dev") {
    r.post("/auth/dev-login", async (c) => {
      const input = await parseBody(c.req.raw, DevLoginSchema);
      const now = new Date();
      const { encryptedDek, dekVersion } = await deps.vault.generateWrappedDek();

      const { user, org, role } = await deps.dbScope.system().transaction(async (tx) => {
        const devGithubId = `dev:${input.githubLogin}`;
        const devEmail = `${input.githubLogin.trim().toLowerCase()}@dev.local.invalid`;
        const [upsertedUser] = await tx
          .insert(users)
          .values({
            githubId: devGithubId,
            githubLogin: input.githubLogin,
            name: input.name ?? input.githubLogin,
            email: devEmail,
            verifiedEmails: [devEmail],
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: users.githubId,
            set: {
              githubLogin: input.githubLogin,
              name: input.name ?? input.githubLogin,
              email: devEmail,
              verifiedEmails: [devEmail],
              updatedAt: now,
            },
          })
          .returning();

        if (!upsertedUser) {
          throw new Error("Failed to upsert dev user");
        }

        let targetOrg: OrganizationRow | undefined;
        if (input.orgSlug) {
          await tx
            .insert(organizations)
            .values({
              slug: input.orgSlug,
              name: input.orgName ?? input.orgSlug,
              isPersonal: false,
              encryptedDek,
              dekVersion,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing({ target: organizations.slug });

          const [resolvedOrg] = await tx
            .select()
            .from(organizations)
            .where(eq(organizations.slug, input.orgSlug))
            .limit(1);
          targetOrg = resolvedOrg;
        } else {
          const [existingMember] = await tx
            .select({ org: organizations })
            .from(orgMembers)
            .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
            .where(eq(orgMembers.userId, upsertedUser.id))
            .orderBy(asc(orgMembers.createdAt))
            .limit(1);

          if (existingMember) {
            targetOrg = existingMember.org;
          } else {
            const personalSlug = slugifyOrg(input.githubLogin);
            const [slugConflict] = await tx
              .select({ id: organizations.id })
              .from(organizations)
              .where(eq(organizations.slug, personalSlug))
              .limit(1);
            const finalSlug = slugConflict
              ? `${personalSlug.slice(0, 40)}-${upsertedUser.id.slice(0, 6)}`
              : personalSlug;

            await tx
              .insert(organizations)
              .values({
                slug: finalSlug,
                name: input.orgName ?? input.name ?? input.githubLogin,
                isPersonal: true,
                encryptedDek,
                dekVersion,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing({ target: organizations.slug });

            const [resolvedPersonal] = await tx
              .select()
              .from(organizations)
              .where(eq(organizations.slug, finalSlug))
              .limit(1);
            targetOrg = resolvedPersonal;
          }
        }

        if (!targetOrg) {
          throw new Error("Failed to resolve organization for dev login");
        }

        await tx
          .insert(orgMembers)
          .values({
            orgId: targetOrg.id,
            userId: upsertedUser.id,
            role: "owner",
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] });

        const [member] = await tx
          .select()
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, targetOrg.id), eq(orgMembers.userId, upsertedUser.id)))
          .limit(1);

        if (!member) {
          throw new Error("Failed to resolve membership for dev login");
        }

        return { user: upsertedUser, org: targetOrg, role: member.role };
      });

      const { rawToken } = await createSession(deps.dbScope, {
        userId: user.id,
        activeOrgId: org.id,
        userAgent: c.req.header("user-agent") ?? null,
        ipAddress: c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null,
        ttlDays: deps.sessionTtlDays,
      });

      c.header(
        "Set-Cookie",
        buildCookieHeader(sessCookie, rawToken, {
          maxAgeSec: deps.sessionTtlDays * 24 * 60 * 60,
          https,
        }),
      );

      return c.json(await buildAuthMe(deps, user, org, role));
    });
  }

  return r;
}

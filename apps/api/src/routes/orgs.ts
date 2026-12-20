import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  AcceptInvitationResponseSchema,
  CreateOrgInvitationSchema,
  CreateOrganizationSchema,
  OrgInvitationDtoSchema,
  OrgMemberDtoSchema,
  OrgSecretsListResponseSchema,
  OrgSlugSchema,
  OrganizationDetailSchema,
  OrganizationSummarySchema,
  SecretMetaSchema,
  SecretNameSchema,
  UpdateOrgMemberRoleSchema,
  UpdateOrganizationSchema,
  UpsertSecretSchema,
  slugifyOrg,
  type AuthMode,
  type OrgInvitationDto,
  type OrgMemberDto,
  type OrgMemberRole,
  type OrganizationDetail,
  type OrganizationSummary,
} from "@sdlc-ai/shared";
import {
  createAuthMiddleware,
  createUserOnlyAuthMiddleware,
  getAuth,
  getUserAuth,
  requireOrgParamAccess,
} from "../auth/middleware.js";
import { generateOpaqueToken, hashToken } from "../auth/session.js";
import type { TenantVault } from "../crypto/vault.js";
import {
  orgInvitations,
  orgMembers,
  orgSecrets,
  organizations,
  users,
  type OrgInvitationRow,
  type OrganizationRow,
  type UserRow,
} from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import type { ProjectRegistry } from "../integrations/project-registry.js";
import { revokeMemberMcpAccess } from "../mcp/tokens.js";
import { parseBody } from "./body.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OrgRoutesDeps {
  dbScope: DbScope;
  vault: TenantVault;
  authMode: AuthMode;
  controlPlaneUrl: string;
  sessionTtlDays?: number;
  registry?: Pick<ProjectRegistry, "invalidateOrg">;
  onDeleteOrg?: (orgId: string) => Promise<void>;
}

function isPgUniqueViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur && typeof cur === "object"; i++) {
    if ("code" in cur && (cur as { code?: unknown }).code === "23505") {
      return true;
    }
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

function toOrgSummary(org: OrganizationRow, role: OrgMemberRole): OrganizationSummary {
  return OrganizationSummarySchema.parse({
    id: org.id,
    slug: org.slug,
    name: org.name,
    isPersonal: org.isPersonal,
    role,
    maxConcurrentTasks: org.maxConcurrentTasks,
    createdAt: org.createdAt.toISOString(),
  });
}

function toOrgDetail(org: OrganizationRow, role: OrgMemberRole): OrganizationDetail {
  return OrganizationDetailSchema.parse({
    id: org.id,
    slug: org.slug,
    name: org.name,
    isPersonal: org.isPersonal,
    role,
    maxConcurrentTasks: org.maxConcurrentTasks,
    dekVersion: org.dekVersion,
    hasEfsAccessPoint: Boolean(org.efsAccessPointId),
    createdAt: org.createdAt.toISOString(),
    updatedAt: org.updatedAt.toISOString(),
  });
}

function toOrgMemberDto(
  member: { id: string; orgId: string; userId: string; role: OrgMemberRole; createdAt: Date },
  user: UserRow,
): OrgMemberDto {
  return OrgMemberDtoSchema.parse({
    id: member.id,
    orgId: member.orgId,
    userId: member.userId,
    role: member.role,
    user: {
      id: user.id,
      githubLogin: user.githubLogin,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
    },
    createdAt: member.createdAt.toISOString(),
  });
}

function toOrgInvitationDto(inv: OrgInvitationRow, inviteUrl?: string): OrgInvitationDto {
  return OrgInvitationDtoSchema.parse({
    id: inv.id,
    orgId: inv.orgId,
    email: inv.email,
    role: inv.role,
    expiresAt: inv.expiresAt.toISOString(),
    acceptedAt: inv.acceptedAt ? inv.acceptedAt.toISOString() : null,
    createdAt: inv.createdAt.toISOString(),
    ...(inviteUrl ? { inviteUrl } : {}),
  });
}

/**
 * Organization administration is browser-only. Every handler resolves its caller through `getAuth`,
 * `getUserAuth`, or `requireOrgParamAccess`, all of which reject API tokens (`sdlc_mcp_*` / `sdlc_oa_*`) with 403.
 */
export function orgRoutes(deps: OrgRoutesDeps): Hono {
  const r = new Hono();
  const authDeps = {
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode: deps.authMode,
    controlPlaneUrl: deps.controlPlaneUrl,
    sessionTtlDays: deps.sessionTtlDays,
  };
  const requireAuth = createAuthMiddleware(authDeps);
  const requireUserAuth = createUserOnlyAuthMiddleware(authDeps);

  r.get("/orgs", requireAuth, async (c) => {
    const auth = getAuth(c);
    const rows = await deps.dbScope.system().query(async (tx) => {
      return tx
        .select({ org: organizations, role: orgMembers.role })
        .from(orgMembers)
        .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
        .where(eq(orgMembers.userId, auth.user.id))
        .orderBy(asc(orgMembers.createdAt));
    });
    return c.json(rows.map((row) => toOrgSummary(row.org, row.role)));
  });

  r.post("/orgs", requireUserAuth, async (c) => {
    const auth = getUserAuth(c);
    const input = await parseBody(c.req.raw, CreateOrganizationSchema);
    const slug = OrgSlugSchema.parse(input.slug ?? slugifyOrg(input.name));
    const { encryptedDek, dekVersion } = await deps.vault.generateWrappedDek();
    const now = new Date();

    try {
      const org = await deps.dbScope.system().transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.slug, slug))
          .limit(1);
        if (existing) {
          throw new HttpError(409, `Organization slug "${slug}" is already taken`);
        }

        const [created] = await tx
          .insert(organizations)
          .values({
            slug,
            name: input.name,
            isPersonal: false,
            encryptedDek,
            dekVersion,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!created) {
          throw new Error("Failed to create organization");
        }

        await tx.insert(orgMembers).values({
          orgId: created.id,
          userId: auth.user.id,
          role: "owner",
          createdAt: now,
          updatedAt: now,
        });

        return created;
      });

      return c.json(toOrgDetail(org, "owner"), 201);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new HttpError(409, `Organization slug "${slug}" is already taken`);
      }
      throw err;
    }
  });

  r.get("/orgs/:orgId", requireAuth, async (c) => {
    const { org, role } = await requireOrgParamAccess(c, deps.dbScope, "member");
    return c.json(toOrgDetail(org, role));
  });

  r.patch("/orgs/:orgId", requireAuth, async (c) => {
    const { org, role } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const input = await parseBody(c.req.raw, UpdateOrganizationSchema);
    const now = new Date();

    const updated = await deps.dbScope.system().transaction(async (tx) => {
      const [row] = await tx
        .update(organizations)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: input.maxConcurrentTasks } : {}),
          updatedAt: now,
        })
        .where(eq(organizations.id, org.id))
        .returning();
      if (!row) {
        throw new HttpError(404, "Organization not found");
      }
      return row;
    });

    return c.json(toOrgDetail(updated, role));
  });

  r.delete("/orgs/:orgId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "owner");

    if (deps.onDeleteOrg) {
      await deps.onDeleteOrg(org.id);
    }

    await deps.dbScope.system().transaction(async (tx) => {
      await tx.delete(organizations).where(eq(organizations.id, org.id));
    });

    deps.registry?.invalidateOrg(org.id);
    deps.vault.invalidateOrg(org.id);
    return c.json({ ok: true, id: org.id });
  });

  r.get("/orgs/:orgId/members", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    const rows = await deps.dbScope.forOrg(org.id).query(async (tx) => {
      return tx
        .select({ member: orgMembers, user: users })
        .from(orgMembers)
        .innerJoin(users, eq(orgMembers.userId, users.id))
        .where(eq(orgMembers.orgId, org.id))
        .orderBy(asc(orgMembers.createdAt));
    });
    return c.json(rows.map((row) => toOrgMemberDto(row.member, row.user)));
  });

  r.patch("/orgs/:orgId/members/:userId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "owner");
    const targetUserId = c.req.param("userId")?.trim() ?? "";
    if (!UUID_RE.test(targetUserId)) {
      throw new HttpError(400, "Invalid user ID");
    }

    const input = await parseBody(c.req.raw, UpdateOrgMemberRoleSchema);
    const now = new Date();

    const updated = await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org-owners:${org.id}`}))`);

      const [target] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, targetUserId)))
        .limit(1);

      if (!target) {
        throw new HttpError(404, "Member not found");
      }

      if (target.role === "owner" && input.role !== "owner") {
        const owners = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.role, "owner")));
        if (owners.length <= 1) {
          throw new HttpError(409, "Cannot demote the last owner of an organization");
        }
      }

      const [member] = await tx
        .update(orgMembers)
        .set({ role: input.role, updatedAt: now })
        .where(eq(orgMembers.id, target.id))
        .returning();

      // Revoke MCP tokens / OAuth grants the member issued that their new role may no longer hold
      // (admin-role or unrestricted access after a demotion to member).
      await revokeMemberMcpAccess(tx, org.id, targetUserId, input.role, now);

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1);

      if (!member || !user) {
        throw new HttpError(404, "Member not found");
      }
      return toOrgMemberDto(member, user);
    });

    return c.json(updated);
  });

  r.delete("/orgs/:orgId/members/:userId", requireAuth, async (c) => {
    const { org, role: actorRole } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const targetUserId = c.req.param("userId")?.trim() ?? "";
    if (!UUID_RE.test(targetUserId)) {
      throw new HttpError(400, "Invalid user ID");
    }

    await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org-owners:${org.id}`}))`);

      const [target] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.userId, targetUserId)))
        .limit(1);

      if (!target) {
        throw new HttpError(404, "Member not found");
      }

      if (target.role === "owner") {
        if (actorRole !== "owner") {
          throw new HttpError(403, "Only an owner can remove another owner");
        }
        const owners = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, org.id), eq(orgMembers.role, "owner")));
        if (owners.length <= 1) {
          throw new HttpError(409, "Cannot remove the last owner of an organization");
        }
      }

      await tx.delete(orgMembers).where(eq(orgMembers.id, target.id));
      // A removed member keeps no programmatic access: revoke every MCP token and OAuth grant they issued.
      await revokeMemberMcpAccess(tx, org.id, targetUserId, null);
    });

    return c.json({ ok: true });
  });

  r.get("/orgs/:orgId/invitations", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const rows = await deps.dbScope.forOrg(org.id).query(async (tx) => {
      return tx
        .select()
        .from(orgInvitations)
        .where(eq(orgInvitations.orgId, org.id))
        .orderBy(desc(orgInvitations.createdAt));
    });
    return c.json(rows.map((inv) => toOrgInvitationDto(inv)));
  });

  r.post("/orgs/:orgId/invitations", requireAuth, async (c) => {
    const { auth, org, role: actorRole } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const input = await parseBody(c.req.raw, CreateOrgInvitationSchema);

    if (input.role === "owner" && actorRole !== "owner") {
      throw new HttpError(403, "Only an owner can invite another owner");
    }

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000);
    const normalizedEmail = input.email ? input.email.trim().toLowerCase() : null;

    const created = await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      const [row] = await tx
        .insert(orgInvitations)
        .values({
          orgId: org.id,
          email: normalizedEmail,
          role: input.role,
          tokenHash,
          invitedByUserId: auth.user.id,
          expiresAt,
          createdAt: now,
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create invitation");
      }
      return row;
    });

    const inviteUrl = `${deps.controlPlaneUrl.replace(/\/+$/, "")}/invite/${rawToken}`;
    return c.json(toOrgInvitationDto(created, inviteUrl), 201);
  });

  r.delete("/orgs/:orgId/invitations/:invitationId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const invitationId = c.req.param("invitationId")?.trim() ?? "";
    if (!UUID_RE.test(invitationId)) {
      throw new HttpError(400, "Invalid invitation ID");
    }

    await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      const deleted = await tx
        .delete(orgInvitations)
        .where(and(eq(orgInvitations.orgId, org.id), eq(orgInvitations.id, invitationId)))
        .returning({ id: orgInvitations.id });
      if (deleted.length === 0) {
        throw new HttpError(404, "Invitation not found");
      }
    });

    return c.json({ ok: true });
  });

  r.post("/invitations/:token/accept", requireUserAuth, async (c) => {
    const auth = getUserAuth(c);
    const rawToken = c.req.param("token")?.trim() ?? "";
    if (!rawToken) {
      throw new HttpError(400, "Invitation token is required");
    }

    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const verifiedSet = new Set(auth.verifiedEmails.map((email) => email.trim().toLowerCase()));

    const acceptedOrg = await deps.dbScope.system().transaction(async (tx) => {
      const [inv] = await tx
        .select()
        .from(orgInvitations)
        .where(eq(orgInvitations.tokenHash, tokenHash))
        .for("update")
        .limit(1);

      if (!inv) {
        throw new HttpError(404, "Invitation not found");
      }
      if (inv.acceptedAt !== null) {
        throw new HttpError(409, "Invitation has already been accepted");
      }
      if (inv.expiresAt.getTime() <= now.getTime()) {
        throw new HttpError(410, "Invitation has expired");
      }

      if (inv.email !== null) {
        const expectedEmail = inv.email.trim().toLowerCase();
        if (!verifiedSet.has(expectedEmail)) {
          throw new HttpError(403, "Your verified email address does not match this invitation");
        }
      }

      const [claimed] = await tx
        .update(orgInvitations)
        .set({ acceptedAt: now })
        .where(and(eq(orgInvitations.id, inv.id), isNull(orgInvitations.acceptedAt)))
        .returning({ id: orgInvitations.id });

      if (!claimed) {
        throw new HttpError(409, "Invitation has already been accepted");
      }

      await tx
        .insert(orgMembers)
        .values({
          orgId: inv.orgId,
          userId: auth.user.id,
          role: inv.role,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] });

      const [member] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, inv.orgId), eq(orgMembers.userId, auth.user.id)))
        .limit(1);

      const [org] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, inv.orgId))
        .limit(1);

      if (!org || !member) {
        throw new HttpError(404, "Organization not found");
      }

      return toOrgSummary(org, member.role);
    });

    return c.json(AcceptInvitationResponseSchema.parse({ org: acceptedOrg }));
  });

  r.get("/orgs/:orgId/secrets", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    const rows = await deps.dbScope.forOrg(org.id).query(async (tx) => {
      return tx
        .select({
          name: orgSecrets.name,
          hint: orgSecrets.hint,
          updatedAt: orgSecrets.updatedAt,
        })
        .from(orgSecrets)
        .where(eq(orgSecrets.orgId, org.id))
        .orderBy(asc(orgSecrets.name));
    });

    return c.json(
      OrgSecretsListResponseSchema.parse({
        secrets: rows.map((row) => ({
          name: row.name,
          hint: row.hint,
          updatedAt: row.updatedAt.toISOString(),
        })),
        dekVersion: org.dekVersion,
      }),
    );
  });

  r.put("/orgs/:orgId/secrets/:name", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const rawName = c.req.param("name") ?? "";
    const parsedName = SecretNameSchema.safeParse(rawName);
    if (!parsedName.success) {
      throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
    }

    const input = await parseBody(c.req.raw, UpsertSecretSchema);
    const now = new Date();

    const meta = await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      const encrypted = await deps.vault.encryptSecret(org.id, "org", parsedName.data, input.value, tx);
      const [row] = await tx
        .insert(orgSecrets)
        .values({
          orgId: org.id,
          name: parsedName.data,
          ciphertext: encrypted.ciphertext,
          hint: encrypted.hint,
          dekVersion: encrypted.dekVersion,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [orgSecrets.orgId, orgSecrets.name],
          set: {
            ciphertext: encrypted.ciphertext,
            hint: encrypted.hint,
            dekVersion: encrypted.dekVersion,
            updatedAt: now,
          },
        })
        .returning();

      if (!row) {
        throw new Error("Failed to store organization secret");
      }
      return SecretMetaSchema.parse({
        name: row.name,
        hint: row.hint,
        updatedAt: row.updatedAt.toISOString(),
      });
    });

    deps.registry?.invalidateOrg(org.id);
    return c.json(meta);
  });

  r.delete("/orgs/:orgId/secrets/:name", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const rawName = c.req.param("name") ?? "";
    const parsedName = SecretNameSchema.safeParse(rawName);
    if (!parsedName.success) {
      throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
    }

    await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      await tx
        .delete(orgSecrets)
        .where(and(eq(orgSecrets.orgId, org.id), eq(orgSecrets.name, parsedName.data)));
    });

    deps.registry?.invalidateOrg(org.id);
    return c.json({ ok: true });
  });

  return r;
}

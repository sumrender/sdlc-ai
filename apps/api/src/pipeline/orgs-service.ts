import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  AcceptInvitationResponseSchema,
  OrgInvitationDtoSchema,
  OrgMemberDtoSchema,
  OrgSecretsListResponseSchema,
  OrgSlugSchema,
  OrganizationDetailSchema,
  OrganizationSummarySchema,
  SecretMetaSchema,
  slugifyOrg,
  type AcceptInvitationResponse,
  type CreateOrgInvitationInput,
  type CreateOrganizationInput,
  type OrgInvitationDto,
  type OrgMemberDto,
  type OrgMemberRole,
  type OrgSecretsListResponse,
  type OrganizationDetail,
  type OrganizationSummary,
  type SecretMeta,
  type UpdateOrganizationInput,
} from "@sdlc-ai/shared";
import { generateOpaqueToken, hashToken } from "../auth/session.js";
import type { TenantVault } from "../crypto/vault.js";
import { isPgUniqueViolation } from "../db/errors.js";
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

export interface OrgServiceDeps {
  dbScope: DbScope;
  vault: TenantVault;
  controlPlaneUrl: string;
  registry?: Pick<ProjectRegistry, "invalidateOrg">;
  onDeleteOrg?: (orgId: string) => Promise<void>;
}

export function toOrgSummary(org: OrganizationRow, role: OrgMemberRole): OrganizationSummary {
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

export function toOrgDetail(org: OrganizationRow, role: OrgMemberRole): OrganizationDetail {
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

export class OrgService {
  private readonly deps: OrgServiceDeps;

  constructor(deps: OrgServiceDeps) {
    this.deps = deps;
  }

  async listUserOrgs(userId: string): Promise<OrganizationSummary[]> {
    const rows = await this.deps.dbScope.system().query(async (tx) => {
      return tx
        .select({ org: organizations, role: orgMembers.role })
        .from(orgMembers)
        .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
        .where(eq(orgMembers.userId, userId))
        .orderBy(asc(orgMembers.createdAt));
    });
    return rows.map((row) => toOrgSummary(row.org, row.role));
  }

  async createOrg(userId: string, input: CreateOrganizationInput): Promise<OrganizationDetail> {
    const slug = OrgSlugSchema.parse(input.slug ?? slugifyOrg(input.name));
    const { encryptedDek, dekVersion } = await this.deps.vault.generateWrappedDek();
    const now = new Date();

    try {
      const org = await this.deps.dbScope.system().transaction(async (tx) => {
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
          userId,
          role: "owner",
          createdAt: now,
          updatedAt: now,
        });

        return created;
      });

      return toOrgDetail(org, "owner");
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new HttpError(409, `Organization slug "${slug}" is already taken`);
      }
      throw err;
    }
  }

  async updateOrg(
    orgId: string,
    role: OrgMemberRole,
    input: UpdateOrganizationInput,
  ): Promise<OrganizationDetail> {
    const now = new Date();

    const updated = await this.deps.dbScope.system().transaction(async (tx) => {
      const [row] = await tx
        .update(organizations)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: input.maxConcurrentTasks } : {}),
          updatedAt: now,
        })
        .where(eq(organizations.id, orgId))
        .returning();
      if (!row) {
        throw new HttpError(404, "Organization not found");
      }
      return row;
    });

    return toOrgDetail(updated, role);
  }

  async deleteOrg(orgId: string): Promise<{ ok: true; id: string }> {
    if (this.deps.onDeleteOrg) {
      await this.deps.onDeleteOrg(orgId);
    }

    await this.deps.dbScope.system().transaction(async (tx) => {
      await tx.delete(organizations).where(eq(organizations.id, orgId));
    });

    this.deps.registry?.invalidateOrg(orgId);
    this.deps.vault.invalidateOrg(orgId);
    return { ok: true, id: orgId };
  }

  async listMembers(orgId: string): Promise<OrgMemberDto[]> {
    const rows = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      return tx
        .select({ member: orgMembers, user: users })
        .from(orgMembers)
        .innerJoin(users, eq(orgMembers.userId, users.id))
        .where(eq(orgMembers.orgId, orgId))
        .orderBy(asc(orgMembers.createdAt));
    });
    return rows.map((row) => toOrgMemberDto(row.member, row.user));
  }

  async updateMemberRole(
    orgId: string,
    targetUserId: string,
    newRole: OrgMemberRole,
  ): Promise<OrgMemberDto> {
    const now = new Date();

    return this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org-owners:${orgId}`}))`);

      const [target] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, targetUserId)))
        .limit(1);

      if (!target) {
        throw new HttpError(404, "Member not found");
      }

      if (target.role === "owner" && newRole !== "owner") {
        const owners = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.role, "owner")));
        if (owners.length <= 1) {
          throw new HttpError(409, "Cannot demote the last owner of an organization");
        }
      }

      const [member] = await tx
        .update(orgMembers)
        .set({ role: newRole, updatedAt: now })
        .where(eq(orgMembers.id, target.id))
        .returning();

      // Revoke MCP tokens / OAuth grants the member issued that their new role may no longer hold
      // (admin-role or unrestricted access after a demotion to member).
      await revokeMemberMcpAccess(tx, orgId, targetUserId, newRole, now);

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
  }

  async removeMember(
    orgId: string,
    actorRole: OrgMemberRole,
    targetUserId: string,
  ): Promise<void> {
    await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org-owners:${orgId}`}))`);

      const [target] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, targetUserId)))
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
          .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.role, "owner")));
        if (owners.length <= 1) {
          throw new HttpError(409, "Cannot remove the last owner of an organization");
        }
      }

      await tx.delete(orgMembers).where(eq(orgMembers.id, target.id));
      // A removed member keeps no programmatic access: revoke every MCP token and OAuth grant they issued.
      await revokeMemberMcpAccess(tx, orgId, targetUserId, null);
    });
  }

  async listInvitations(orgId: string): Promise<OrgInvitationDto[]> {
    const rows = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      return tx
        .select()
        .from(orgInvitations)
        .where(eq(orgInvitations.orgId, orgId))
        .orderBy(desc(orgInvitations.createdAt));
    });
    return rows.map((inv) => toOrgInvitationDto(inv));
  }

  async createInvitation(
    orgId: string,
    actorUserId: string,
    actorRole: OrgMemberRole,
    input: CreateOrgInvitationInput,
  ): Promise<OrgInvitationDto> {
    if (input.role === "owner" && actorRole !== "owner") {
      throw new HttpError(403, "Only an owner can invite another owner");
    }

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000);
    const normalizedEmail = input.email ? input.email.trim().toLowerCase() : null;

    const created = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      const [row] = await tx
        .insert(orgInvitations)
        .values({
          orgId,
          email: normalizedEmail,
          role: input.role,
          tokenHash,
          invitedByUserId: actorUserId,
          expiresAt,
          createdAt: now,
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create invitation");
      }
      return row;
    });

    const inviteUrl = `${this.deps.controlPlaneUrl.replace(/\/+$/, "")}/invite/${rawToken}`;
    return toOrgInvitationDto(created, inviteUrl);
  }

  async deleteInvitation(orgId: string, invitationId: string): Promise<void> {
    await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      const deleted = await tx
        .delete(orgInvitations)
        .where(and(eq(orgInvitations.orgId, orgId), eq(orgInvitations.id, invitationId)))
        .returning({ id: orgInvitations.id });
      if (deleted.length === 0) {
        throw new HttpError(404, "Invitation not found");
      }
    });
  }

  async acceptInvitation(
    userId: string,
    verifiedEmails: readonly string[],
    rawToken: string,
  ): Promise<AcceptInvitationResponse> {
    const tokenHash = hashToken(rawToken);
    const now = new Date();
    const verifiedSet = new Set(verifiedEmails.map((email) => email.trim().toLowerCase()));

    const acceptedOrg = await this.deps.dbScope.system().transaction(async (tx) => {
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
          userId,
          role: inv.role,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [orgMembers.orgId, orgMembers.userId] });

      const [member] = await tx
        .select()
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, inv.orgId), eq(orgMembers.userId, userId)))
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

    return AcceptInvitationResponseSchema.parse({ org: acceptedOrg });
  }

  async listOrgSecrets(org: Pick<OrganizationRow, "id" | "dekVersion">): Promise<OrgSecretsListResponse> {
    const rows = await this.deps.dbScope.forOrg(org.id).query(async (tx) => {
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

    return OrgSecretsListResponseSchema.parse({
      secrets: rows.map((row) => ({
        name: row.name,
        hint: row.hint,
        updatedAt: row.updatedAt.toISOString(),
      })),
      dekVersion: org.dekVersion,
    });
  }

  async upsertOrgSecret(orgId: string, name: string, value: string): Promise<SecretMeta> {
    const now = new Date();

    const meta = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      const encrypted = await this.deps.vault.encryptSecret(orgId, "org", name, value, tx);
      const [row] = await tx
        .insert(orgSecrets)
        .values({
          orgId,
          name,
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

    this.deps.registry?.invalidateOrg(orgId);
    return meta;
  }

  async deleteOrgSecret(orgId: string, name: string): Promise<void> {
    await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx
        .delete(orgSecrets)
        .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)));
    });

    this.deps.registry?.invalidateOrg(orgId);
  }
}

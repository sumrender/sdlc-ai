import { Hono } from "hono";
import {
  CreateOrgInvitationSchema,
  CreateOrganizationSchema,
  SecretNameSchema,
  UpdateOrgMemberRoleSchema,
  UpdateOrganizationSchema,
  UpsertSecretSchema,
  type AuthMode,
} from "@sdlc-ai/shared";
import {
  createAuthMiddleware,
  createUserOnlyAuthMiddleware,
  getAuth,
  getUserAuth,
  requireOrgParamAccess,
} from "../auth/middleware.js";
import type { TenantVault } from "../crypto/vault.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import type { ProjectRegistry } from "../integrations/project-registry.js";
import { OrgService, toOrgDetail } from "../pipeline/orgs-service.js";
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
  orgService?: OrgService;
}

/**
 * Organization administration is browser-only. Every handler resolves its caller through `getAuth`,
 * `getUserAuth`, or `requireOrgParamAccess`, all of which reject API tokens (`sdlc_mcp_*` / `sdlc_oa_*`) with 403.
 */
export function orgRoutes(deps: OrgRoutesDeps): Hono {
  const r = new Hono();
  const orgService =
    deps.orgService ??
    new OrgService({
      dbScope: deps.dbScope,
      vault: deps.vault,
      controlPlaneUrl: deps.controlPlaneUrl,
      registry: deps.registry,
      onDeleteOrg: deps.onDeleteOrg,
    });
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
    return c.json(await orgService.listUserOrgs(auth.user.id));
  });

  r.post("/orgs", requireUserAuth, async (c) => {
    const auth = getUserAuth(c);
    const input = await parseBody(c.req.raw, CreateOrganizationSchema);
    return c.json(await orgService.createOrg(auth.user.id, input), 201);
  });

  r.get("/orgs/:orgId", requireAuth, async (c) => {
    const { org, role } = await requireOrgParamAccess(c, deps.dbScope, "member");
    return c.json(toOrgDetail(org, role));
  });

  r.patch("/orgs/:orgId", requireAuth, async (c) => {
    const { org, role } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const input = await parseBody(c.req.raw, UpdateOrganizationSchema);
    return c.json(await orgService.updateOrg(org.id, role, input));
  });

  r.delete("/orgs/:orgId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "owner");
    return c.json(await orgService.deleteOrg(org.id));
  });

  r.get("/orgs/:orgId/members", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    return c.json(await orgService.listMembers(org.id));
  });

  r.patch("/orgs/:orgId/members/:userId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "owner");
    const targetUserId = c.req.param("userId")?.trim() ?? "";
    if (!UUID_RE.test(targetUserId)) {
      throw new HttpError(400, "Invalid user ID");
    }
    const input = await parseBody(c.req.raw, UpdateOrgMemberRoleSchema);
    return c.json(await orgService.updateMemberRole(org.id, targetUserId, input.role));
  });

  r.delete("/orgs/:orgId/members/:userId", requireAuth, async (c) => {
    const { org, role: actorRole } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const targetUserId = c.req.param("userId")?.trim() ?? "";
    if (!UUID_RE.test(targetUserId)) {
      throw new HttpError(400, "Invalid user ID");
    }
    await orgService.removeMember(org.id, actorRole, targetUserId);
    return c.json({ ok: true });
  });

  r.get("/orgs/:orgId/invitations", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    return c.json(await orgService.listInvitations(org.id));
  });

  r.post("/orgs/:orgId/invitations", requireAuth, async (c) => {
    const { auth, org, role: actorRole } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const input = await parseBody(c.req.raw, CreateOrgInvitationSchema);
    return c.json(await orgService.createInvitation(org.id, auth.user.id, actorRole, input), 201);
  });

  r.delete("/orgs/:orgId/invitations/:invitationId", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const invitationId = c.req.param("invitationId")?.trim() ?? "";
    if (!UUID_RE.test(invitationId)) {
      throw new HttpError(400, "Invalid invitation ID");
    }
    await orgService.deleteInvitation(org.id, invitationId);
    return c.json({ ok: true });
  });

  r.post("/invitations/:token/accept", requireUserAuth, async (c) => {
    const auth = getUserAuth(c);
    const rawToken = c.req.param("token")?.trim() ?? "";
    if (!rawToken) {
      throw new HttpError(400, "Invitation token is required");
    }
    return c.json(await orgService.acceptInvitation(auth.user.id, auth.verifiedEmails, rawToken));
  });

  r.get("/orgs/:orgId/secrets", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    return c.json(await orgService.listOrgSecrets(org));
  });

  r.put("/orgs/:orgId/secrets/:name", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const rawName = c.req.param("name") ?? "";
    const parsedName = SecretNameSchema.safeParse(rawName);
    if (!parsedName.success) {
      throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
    }
    const input = await parseBody(c.req.raw, UpsertSecretSchema);
    return c.json(await orgService.upsertOrgSecret(org.id, parsedName.data, input.value));
  });

  r.delete("/orgs/:orgId/secrets/:name", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const rawName = c.req.param("name") ?? "";
    const parsedName = SecretNameSchema.safeParse(rawName);
    if (!parsedName.success) {
      throw new HttpError(400, parsedName.error.issues[0]?.message ?? "Invalid secret name");
    }
    await orgService.deleteOrgSecret(org.id, parsedName.data);
    return c.json({ ok: true });
  });

  return r;
}

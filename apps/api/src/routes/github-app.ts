import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  GitHubInstallationDtoSchema,
  GitHubInstallationReposResponseSchema,
  InstallUrlResponseSchema,
  type AuthMode,
  type GitHubInstallationDto,
} from "@sdlc-ai/shared";
import { createAuthMiddleware, getAuth, requireOrgParamAccess } from "../auth/middleware.js";
import type { TenantVault } from "../crypto/vault.js";
import { githubInstallations, type GitHubInstallationRow } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import type { GitHubAppService } from "../integrations/github-app.js";
import type { ProjectRegistry } from "../integrations/project-registry.js";
import { readBodyWithLimit } from "./body.js";

/** Installation events are small; GitHub itself caps deliveries at 25 MB. */
export const GITHUB_WEBHOOK_MAX_BODY_BYTES = 5 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GitHubAppRoutesDeps {
  dbScope: DbScope;
  vault: TenantVault;
  authMode: AuthMode;
  controlPlaneUrl: string;
  sessionTtlDays?: number;
  githubApp: GitHubAppService;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  registry?: Pick<ProjectRegistry, "invalidateOrg">;
  maxWebhookBodyBytes?: number;
}

function toInstallationDto(row: GitHubInstallationRow): GitHubInstallationDto {
  return GitHubInstallationDtoSchema.parse({
    id: row.id,
    orgId: row.orgId,
    installationId: row.installationId,
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    accountAvatarUrl: row.accountAvatarUrl,
    repositorySelection: row.repositorySelection,
    suspendedAt: row.suspendedAt ? row.suspendedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  });
}

export function githubAppPublicRoutes(deps: GitHubAppRoutesDeps): Hono {
  const r = new Hono();
  const requireAuth = createAuthMiddleware({
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode: deps.authMode,
    controlPlaneUrl: deps.controlPlaneUrl,
    sessionTtlDays: deps.sessionTtlDays,
  });

  r.get("/github/app/callback", requireAuth, async (c) => {
    const auth = getAuth(c);
    const installationId = c.req.query("installation_id")?.trim();
    const state = c.req.query("state")?.trim();
    const code = c.req.query("code")?.trim() || undefined;

    if (!installationId || !state) {
      throw new HttpError(400, "Missing installation_id or state");
    }

    const result = await deps.githubApp.completeInstallation({
      installationId,
      code,
      state,
      sessionUserId: auth.user.id,
      oauthClientId: deps.githubOAuthClientId,
      oauthClientSecret: deps.githubOAuthClientSecret,
    });

    const redirectTarget =
      result.returnTo && result.returnTo !== "/"
        ? result.returnTo
        : "/settings/org?github_app=connected";
    return c.redirect(redirectTarget, 302);
  });

  r.post("/github/webhooks", async (c) => {
    // Unauthenticated endpoint: cap the body BEFORE buffering it for the HMAC check.
    const rawBody = await readBodyWithLimit(c.req.raw, deps.maxWebhookBodyBytes ?? GITHUB_WEBHOOK_MAX_BODY_BYTES);
    const signature = c.req.header("x-hub-signature-256");

    if (!deps.githubApp.verifyWebhookSignature(rawBody, signature)) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8")) as unknown;
    } catch {
      return c.json({ error: "Invalid JSON payload" }, 400);
    }

    const event = c.req.header("x-github-event") ?? "";
    await deps.githubApp.handleWebhook(event, payload);
    return c.json({ ok: true });
  });

  return r;
}

export function githubAppProtectedRoutes(deps: GitHubAppRoutesDeps): Hono {
  const r = new Hono();
  const requireAuth = createAuthMiddleware({
    dbScope: deps.dbScope,
    vault: deps.vault,
    authMode: deps.authMode,
    controlPlaneUrl: deps.controlPlaneUrl,
    sessionTtlDays: deps.sessionTtlDays,
  });

  r.get("/orgs/:orgId/github-app/install-url", requireAuth, async (c) => {
    const { auth, org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const url = deps.githubApp.buildInstallUrl(org.id, auth.user.id, c.req.query("returnTo"));
    return c.json(InstallUrlResponseSchema.parse({ url }));
  });

  r.get("/orgs/:orgId/github-installations", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    const rows = await deps.dbScope.forOrg(org.id).query(async (tx) => {
      return tx
        .select()
        .from(githubInstallations)
        .where(eq(githubInstallations.orgId, org.id))
        .orderBy(desc(githubInstallations.createdAt));
    });
    return c.json(rows.map(toInstallationDto));
  });

  r.get("/orgs/:orgId/github-installations/:id/repos", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "member");
    const id = c.req.param("id")?.trim() ?? "";
    if (!UUID_RE.test(id)) {
      throw new HttpError(400, "Invalid installation ID");
    }

    const row = await deps.dbScope.forOrg(org.id).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(githubInstallations)
        .where(and(eq(githubInstallations.orgId, org.id), eq(githubInstallations.id, id)))
        .limit(1);
      return found ?? null;
    });

    if (!row) {
      throw new HttpError(404, "GitHub App installation not found");
    }
    if (row.suspendedAt) {
      throw new HttpError(409, "GitHub App installation is suspended");
    }

    const repos = await deps.githubApp.listInstallationRepos(row.installationId);
    return c.json(GitHubInstallationReposResponseSchema.parse({ repos }));
  });

  r.delete("/orgs/:orgId/github-installations/:id", requireAuth, async (c) => {
    const { org } = await requireOrgParamAccess(c, deps.dbScope, "admin");
    const id = c.req.param("id")?.trim() ?? "";
    if (!UUID_RE.test(id)) {
      throw new HttpError(400, "Invalid installation ID");
    }

    const deleted = await deps.dbScope.forOrg(org.id).transaction(async (tx) => {
      const rows = await tx
        .delete(githubInstallations)
        .where(and(eq(githubInstallations.orgId, org.id), eq(githubInstallations.id, id)))
        .returning();
      return rows[0] ?? null;
    });

    if (!deleted) {
      throw new HttpError(404, "GitHub App installation not found");
    }

    deps.githubApp.invalidateInstallationCache(deleted.installationId);
    deps.registry?.invalidateOrg(org.id);
    return c.json({ ok: true });
  });

  return r;
}

export function githubAppRoutes(deps: GitHubAppRoutesDeps): Hono {
  const r = new Hono();
  r.route("/", githubAppPublicRoutes(deps));
  r.route("/", githubAppProtectedRoutes(deps));
  return r;
}

import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { GitHubRepoOption } from "@sdlc-ai/shared";
import { exchangeCodeForToken } from "../auth/github-oauth.js";
import { sanitizeReturnTo, signStateToken, verifyStateToken } from "../auth/session.js";
import {
  githubInstallations,
  orgMembers,
  projects,
  users,
  type GitHubInstallationRow,
  type ProjectRow,
} from "../db/schema.js";
import { syncPrimaryRepoInstallation } from "../db/repos.js";
import type { DbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";

const GITHUB_API_URL = "https://api.github.com";
const TOKEN_SAFETY_MARGIN_MS = 10 * 60 * 1000;
const DEFAULT_TOKEN_CACHE_TTL_MS = 50 * 60 * 1000;

const InstallStateSchema = z.object({
  orgId: z.string().uuid(),
  userId: z.string().uuid(),
  returnTo: z.string().optional(),
});

const UserInstallationsResponseSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  installations: z.array(
    z.object({
      id: z.union([z.number().int(), z.string()]),
    }),
  ),
});

const AppInstallationDetailSchema = z.object({
  id: z.union([z.number().int(), z.string()]),
  account: z
    .object({
      id: z.union([z.number().int(), z.string().min(1)]).optional(),
      login: z.string().min(1),
      type: z.string().min(1).default("Organization"),
      avatar_url: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  repository_selection: z.string().default("selected"),
  suspended_at: z.string().nullable().optional(),
});

const AuthenticatedUserSchema = z.object({
  id: z.union([z.number().int(), z.string().min(1)]),
  login: z.string().min(1),
});

const OrgMembershipSchema = z.object({
  state: z.string(),
  role: z.string(),
});

type InstallationAccount = NonNullable<z.infer<typeof AppInstallationDetailSchema>["account"]>;
/** Installation metadata after `account` was checked present. */
type InstallationDetail = z.infer<typeof AppInstallationDetailSchema> & { account: InstallationAccount };

const InstallationAccessTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().optional(),
});

const InstallationRepositoriesResponseSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  repositories: z.array(
    z.object({
      id: z.number().int(),
      name: z.string().min(1),
      full_name: z.string().min(1),
      default_branch: z.string().default("main"),
      private: z.boolean().default(false),
      owner: z.object({
        login: z.string().min(1),
      }),
    }),
  ),
});

const InstallationWebhookSchema = z.object({
  action: z.string(),
  installation: z.object({
    id: z.union([z.number().int(), z.string()]),
    repository_selection: z.string().optional(),
    suspended_at: z.string().nullable().optional(),
  }),
});

const InstallationRepositoriesWebhookSchema = z.object({
  action: z.string(),
  repository_selection: z.string().optional(),
  installation: z.object({
    id: z.union([z.number().int(), z.string()]),
    repository_selection: z.string().optional(),
  }),
});

export function normalizePrivateKeyPem(raw: string): string {
  const unescaped = raw.trim().replace(/\\n/g, "\n");
  if (unescaped.includes("-----BEGIN")) {
    return unescaped;
  }
  const decoded = Buffer.from(unescaped, "base64").toString("utf8").trim().replace(/\\n/g, "\n");
  if (decoded.includes("-----BEGIN")) {
    return decoded;
  }
  return unescaped;
}

export function signGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const pem = normalizePrivateKeyPem(privateKeyPem);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: appId,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput, "utf8");
  signer.end();
  const sigB64 = signer.sign(pem).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

export type VerifyUserInstallationHook = (args: {
  installationId: string;
  code?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  fetchFn: typeof fetch;
}) => Promise<boolean>;

export interface GitHubAppServiceOptions {
  appId?: string;
  appSlug?: string;
  privateKey?: string;
  webhookSecret?: string;
  stateSecret: string | Buffer;
  dbScope: DbScope;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  onOrgInvalidated?: (orgId: string) => void;
  verifyUserInstallation?: VerifyUserInstallationHook;
}

interface CachedTokenEntry {
  token: string;
  expiresAtMs: number;
}

export type RepoAccessCheckResult = "granted" | "denied" | "error";

export type FindMatchingInstallationResult =
  | { status: "matched"; installation: GitHubInstallationRow }
  | { status: "repo_access_missing"; installation: GitHubInstallationRow }
  | { status: "no_matching_installation" }
  | { status: "error" };

export type AutoLinkProjectResult =
  | { status: "linked"; installation: GitHubInstallationRow }
  | { status: "repo_access_missing"; installation: GitHubInstallationRow }
  | { status: "no_matching_installation" }
  | { status: "error" };

type RequestTokenResult =
  | { ok: true; token: string }
  | { ok: false; status: number; invalidPayload?: boolean };

export class GitHubAppService {
  private readonly appId?: string;
  private readonly appSlug?: string;
  private readonly privateKey?: string;
  private readonly webhookSecret?: string;
  private readonly stateSecret: string | Buffer;
  private readonly dbScope: DbScope;
  private readonly fetchFn: typeof fetch;
  private readonly nowMs: () => number;
  private readonly onOrgInvalidated?: (orgId: string) => void;
  private readonly verifyUserInstallation?: VerifyUserInstallationHook;
  private readonly tokenCache = new Map<string, CachedTokenEntry>();

  constructor(options: GitHubAppServiceOptions) {
    this.appId = options.appId?.trim() || undefined;
    this.appSlug = options.appSlug?.trim() || undefined;
    this.privateKey = options.privateKey?.trim() || undefined;
    this.webhookSecret = options.webhookSecret?.trim() || undefined;
    this.stateSecret = options.stateSecret;
    this.dbScope = options.dbScope;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowMs = options.nowMs ?? Date.now;
    this.onOrgInvalidated = options.onOrgInvalidated;
    this.verifyUserInstallation = options.verifyUserInstallation;
  }

  isEnabled(): boolean {
    return Boolean(this.appId && this.appSlug && this.privateKey);
  }

  private assertEnabled(): { appId: string; appSlug: string; privateKey: string } {
    if (!this.appId || !this.appSlug || !this.privateKey) {
      throw new HttpError(503, "GitHub App is not configured");
    }
    return { appId: this.appId, appSlug: this.appSlug, privateKey: this.privateKey };
  }

  buildInstallUrl(orgId: string, userId: string, returnTo?: string): string {
    const { appSlug } = this.assertEnabled();
    const state = signStateToken(
      {
        orgId,
        userId,
        returnTo: sanitizeReturnTo(returnTo),
      },
      this.stateSecret,
      600,
      Math.floor(this.nowMs() / 1000),
    );
    return `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
  }

  async completeInstallation(input: {
    installationId: string;
    code?: string;
    state: string;
    sessionUserId: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
    fetchFn?: typeof fetch;
    verifyUserInstallation?: VerifyUserInstallationHook;
  }): Promise<{ installation: GitHubInstallationRow; orgId: string; returnTo: string }> {
    const { appId, privateKey } = this.assertEnabled();
    const fetchImpl = input.fetchFn ?? this.fetchFn;

    const rawState = verifyStateToken(input.state, this.stateSecret, Math.floor(this.nowMs() / 1000));
    const parsedState = InstallStateSchema.safeParse(rawState);
    if (!parsedState.success || parsedState.data.userId !== input.sessionUserId) {
      throw new HttpError(403, "Invalid or expired GitHub App installation state");
    }
    const { orgId, returnTo } = parsedState.data;

    const memberRole = await this.dbScope.forOrg(orgId).query(async (tx) => {
      const [row] = await tx
        .select({ role: orgMembers.role })
        .from(orgMembers)
        .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, input.sessionUserId)))
        .limit(1);
      return row?.role ?? null;
    });
    if (memberRole !== "owner" && memberRole !== "admin") {
      throw new HttpError(403, "Requires admin role or higher");
    }

    // Load the installation with the App's own credentials first: the account
    // it belongs to decides which GitHub-side authority the caller must prove.
    const appJwt = signGitHubAppJwt(appId, privateKey, Math.floor(this.nowMs() / 1000));
    const loadInstallationDetail = async (): Promise<InstallationDetail> => {
      const detailRes = await fetchImpl(
        `${GITHUB_API_URL}/app/installations/${encodeURIComponent(input.installationId)}`,
        {
          headers: {
            Authorization: `Bearer ${appJwt}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "sdlc-ai",
          },
        },
      );
      if (!detailRes.ok) {
        throw new HttpError(502, `Failed to load GitHub App installation (${detailRes.status})`);
      }
      const parsed = AppInstallationDetailSchema.safeParse((await detailRes.json()) as unknown);
      const account = parsed.success ? parsed.data.account : undefined;
      if (!parsed.success || !account) {
        throw new HttpError(502, "Invalid GitHub App installation metadata");
      }
      return { ...parsed.data, account };
    };

    const verifier = input.verifyUserInstallation ?? this.verifyUserInstallation;
    let verifiedOwnership = false;
    let parsedDetail: { data: InstallationDetail } | null = null;
    if (verifier) {
      verifiedOwnership = await verifier({
        installationId: input.installationId,
        code: input.code,
        oauthClientId: input.oauthClientId,
        oauthClientSecret: input.oauthClientSecret,
        fetchFn: fetchImpl,
      });
    } else if (input.code && input.oauthClientId && input.oauthClientSecret) {
      const userAccessToken = await exchangeCodeForToken({
        clientId: input.oauthClientId,
        clientSecret: input.oauthClientSecret,
        code: input.code,
        fetchFn: fetchImpl,
      });
      // 1. The installation must be visible to the GitHub user who completed the flow.
      verifiedOwnership = await this.checkUserHasInstallation(userAccessToken, input.installationId, fetchImpl);
      if (verifiedOwnership) {
        // 2. Visibility is not authority (any org member with repo access can see an
        //    installation): the user must administer the account that owns it.
        parsedDetail = { data: await loadInstallationDetail() };
        verifiedOwnership = await this.checkUserAdministersAccount({
          userAccessToken,
          account: parsedDetail.data.account,
          sessionUserId: input.sessionUserId,
          fetchImpl,
        });
      }
    }

    if (!verifiedOwnership) {
      throw new HttpError(403, "You do not have permission to link this GitHub App installation");
    }

    if (!parsedDetail) {
      parsedDetail = { data: await loadInstallationDetail() };
    }

    const detail = parsedDetail.data;
    const now = new Date(this.nowMs());
    const suspendedAt = detail.suspended_at ? new Date(detail.suspended_at) : null;
    const installationIdStr = String(input.installationId);

    const installation = await this.dbScope.system().transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(githubInstallations)
        .where(eq(githubInstallations.installationId, installationIdStr))
        .limit(1);

      if (existing && existing.orgId !== orgId) {
        throw new HttpError(409, "This GitHub App installation is already connected to another organization");
      }

      const [upserted] = await tx
        .insert(githubInstallations)
        .values({
          orgId,
          installationId: installationIdStr,
          accountLogin: detail.account.login,
          accountType: detail.account.type,
          accountAvatarUrl: detail.account.avatar_url ?? null,
          repositorySelection: detail.repository_selection,
          suspendedAt,
          installedByUserId: input.sessionUserId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: githubInstallations.installationId,
          set: {
            accountLogin: detail.account.login,
            accountType: detail.account.type,
            accountAvatarUrl: detail.account.avatar_url ?? null,
            repositorySelection: detail.repository_selection,
            suspendedAt,
            installedByUserId: input.sessionUserId,
            updatedAt: now,
          },
        })
        .returning();

      if (!upserted) {
        throw new Error("Failed to upsert GitHub installation");
      }
      return upserted;
    });

    this.invalidateInstallationCache(installationIdStr);
    if (!installation.suspendedAt) {
      try {
        await this.autoLinkProjectsForInstallation(installation, fetchImpl);
      } catch {
        // Best-effort auto-linking; never fail the installation callback.
      }
    }
    this.onOrgInvalidated?.(orgId);

    return {
      installation,
      orgId,
      returnTo: sanitizeReturnTo(returnTo),
    };
  }

  /**
   * Proves the GitHub user behind `userAccessToken` may administer the account
   * an installation belongs to:
   * - the token's GitHub identity must be the signed-in user's GitHub identity;
   * - User account: the account must BE that GitHub user;
   * - Organization account: the user must be an active org admin (owner).
   * Anything else (other account types, API errors) is denied.
   */
  private async checkUserAdministersAccount(args: {
    userAccessToken: string;
    account: InstallationAccount;
    sessionUserId: string;
    fetchImpl: typeof fetch;
  }): Promise<boolean> {
    const headers = {
      Authorization: `Bearer ${args.userAccessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "sdlc-ai",
    };

    const userRes = await args.fetchImpl(`${GITHUB_API_URL}/user`, { headers });
    if (!userRes.ok) {
      throw new HttpError(502, `Failed to verify GitHub user identity (${userRes.status})`);
    }
    const ghUser = AuthenticatedUserSchema.safeParse((await userRes.json()) as unknown);
    if (!ghUser.success) {
      throw new HttpError(502, "Unexpected response from GitHub /user");
    }
    const ghUserId = String(ghUser.data.id);

    // Bind the GitHub identity that authorized the install to the signed-in user.
    // (Dev-mode users carry synthetic, non-numeric GitHub ids and are not comparable.)
    const sessionGithubId = await this.dbScope.system().query(async (tx) => {
      const [row] = await tx
        .select({ githubId: users.githubId })
        .from(users)
        .where(eq(users.id, args.sessionUserId))
        .limit(1);
      return row?.githubId ?? null;
    });
    if (sessionGithubId === null) return false;
    if (/^\d+$/.test(sessionGithubId) && sessionGithubId !== ghUserId) return false;

    const accountType = args.account.type.toLowerCase();
    if (accountType === "user") {
      return args.account.id !== undefined && String(args.account.id) === ghUserId;
    }
    if (accountType !== "organization") {
      return false;
    }

    const membershipRes = await args.fetchImpl(
      `${GITHUB_API_URL}/user/memberships/orgs/${encodeURIComponent(args.account.login)}`,
      { headers },
    );
    if (!membershipRes.ok) {
      // 403/404: not a member, or membership not visible to this token — deny.
      return false;
    }
    const membership = OrgMembershipSchema.safeParse((await membershipRes.json()) as unknown);
    return membership.success && membership.data.state === "active" && membership.data.role === "admin";
  }

  private async checkUserHasInstallation(
    userAccessToken: string,
    installationId: string,
    fetchImpl: typeof fetch,
  ): Promise<boolean> {
    const targetId = String(installationId);
    for (let page = 1; page <= 20; page++) {
      const res = await fetchImpl(`${GITHUB_API_URL}/user/installations?per_page=100&page=${page}`, {
        headers: {
          Authorization: `Bearer ${userAccessToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "sdlc-ai",
        },
      });
      if (!res.ok) {
        throw new HttpError(502, `Failed to verify user GitHub installations (${res.status})`);
      }
      const parsed = UserInstallationsResponseSchema.safeParse((await res.json()) as unknown);
      if (!parsed.success) {
        throw new HttpError(502, "Unexpected response from GitHub /user/installations");
      }
      if (parsed.data.installations.some((inst) => String(inst.id) === targetId)) {
        return true;
      }
      if (parsed.data.installations.length < 100) {
        break;
      }
    }
    return false;
  }

  private async requestInstallationToken(
    installationId: string,
    repoName?: string,
    fetchFn?: typeof fetch,
  ): Promise<RequestTokenResult> {
    const { appId, privateKey } = this.assertEnabled();
    const fetchImpl = fetchFn ?? this.fetchFn;
    const cacheKey = `${installationId}:${repoName ?? "*"}`;
    const now = this.nowMs();

    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > now) {
      return { ok: true, token: cached.token };
    }

    const appJwt = signGitHubAppJwt(appId, privateKey, Math.floor(now / 1000));
    const res = await fetchImpl(
      `${GITHUB_API_URL}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${appJwt}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "sdlc-ai",
        },
        body: repoName ? JSON.stringify({ repositories: [repoName] }) : undefined,
      },
    );

    if (!res.ok) {
      return { ok: false, status: res.status };
    }

    const parsed = InstallationAccessTokenResponseSchema.safeParse((await res.json()) as unknown);
    if (!parsed.success) {
      return { ok: false, status: 502, invalidPayload: true };
    }

    const expiresAtMs = parsed.data.expires_at
      ? new Date(parsed.data.expires_at).getTime() - TOKEN_SAFETY_MARGIN_MS
      : now + DEFAULT_TOKEN_CACHE_TTL_MS;

    if (Number.isFinite(expiresAtMs) && expiresAtMs > now) {
      this.tokenCache.set(cacheKey, {
        token: parsed.data.token,
        expiresAtMs,
      });
    }

    return { ok: true, token: parsed.data.token };
  }

  async getInstallationToken(
    installationId: string,
    repoName?: string,
    fetchFn?: typeof fetch,
  ): Promise<string> {
    const result = await this.requestInstallationToken(installationId, repoName, fetchFn);
    if (!result.ok) {
      if (result.invalidPayload) {
        throw new HttpError(502, "Invalid response from GitHub App access_tokens endpoint");
      }
      throw new HttpError(502, `Failed to mint GitHub App installation token (${result.status})`);
    }
    return result.token;
  }

  async checkRepoAccess(
    installationId: string,
    repoName: string,
    fetchFn?: typeof fetch,
  ): Promise<RepoAccessCheckResult> {
    if (!this.isEnabled()) {
      return "error";
    }
    try {
      const result = await this.requestInstallationToken(installationId, repoName, fetchFn);
      if (result.ok) {
        return "granted";
      }
      if (result.status === 403 || result.status === 404 || result.status === 422) {
        return "denied";
      }
      return "error";
    } catch {
      return "error";
    }
  }

  async findMatchingInstallationForRepo(
    orgId: string,
    owner: string,
    repo: string,
    fetchFn?: typeof fetch,
  ): Promise<FindMatchingInstallationResult> {
    if (!this.isEnabled()) {
      return { status: "no_matching_installation" };
    }

    const rows = await this.dbScope.forOrg(orgId).query(async (tx) => {
      return tx
        .select()
        .from(githubInstallations)
        .where(and(eq(githubInstallations.orgId, orgId), isNull(githubInstallations.suspendedAt)))
        .orderBy(desc(githubInstallations.createdAt));
    });

    const normalizedOwner = owner.trim().toLowerCase();
    const candidates = rows.filter((row) => row.accountLogin.toLowerCase() === normalizedOwner);
    if (candidates.length === 0) {
      return { status: "no_matching_installation" };
    }

    let deniedInstallation: GitHubInstallationRow | null = null;
    let sawError = false;
    const trimmedRepo = repo.trim();

    for (const inst of candidates) {
      const access = await this.checkRepoAccess(inst.installationId, trimmedRepo, fetchFn);
      if (access === "granted") {
        return { status: "matched", installation: inst };
      }
      if (access === "denied") {
        deniedInstallation ??= inst;
      } else {
        sawError = true;
      }
    }

    if (deniedInstallation) {
      return { status: "repo_access_missing", installation: deniedInstallation };
    }
    if (sawError) {
      return { status: "error" };
    }
    return { status: "no_matching_installation" };
  }

  async autoLinkProjectsForInstallation(
    installation: GitHubInstallationRow,
    fetchFn?: typeof fetch,
  ): Promise<string[]> {
    if (!this.isEnabled() || installation.suspendedAt) {
      return [];
    }

    const unlinked = await this.dbScope.forOrg(installation.orgId).query(async (tx) => {
      return tx
        .select({ id: projects.id, owner: projects.owner, repo: projects.repo })
        .from(projects)
        .where(and(eq(projects.orgId, installation.orgId), isNull(projects.githubInstallationId)));
    });

    const normalizedLogin = installation.accountLogin.toLowerCase();
    const candidates = unlinked.filter((p) => p.owner.toLowerCase() === normalizedLogin);
    if (candidates.length === 0) {
      return [];
    }

    const matchedIds: string[] = [];
    for (const candidate of candidates) {
      const access = await this.checkRepoAccess(installation.installationId, candidate.repo, fetchFn);
      if (access === "granted") {
        matchedIds.push(candidate.id);
      }
    }
    if (matchedIds.length === 0) {
      return [];
    }

    const now = new Date(this.nowMs());
    const updated = await this.dbScope.forOrg(installation.orgId).transaction(async (tx) => {
      const linked = await tx
        .update(projects)
        .set({ githubInstallationId: installation.id, updatedAt: now })
        .where(
          and(
            eq(projects.orgId, installation.orgId),
            inArray(projects.id, matchedIds),
            isNull(projects.githubInstallationId),
          ),
        )
        .returning({ id: projects.id });
      for (const row of linked) {
        await syncPrimaryRepoInstallation(tx, installation.orgId, row.id, installation.id);
      }
      return linked;
    });

    return updated.map((row) => row.id);
  }

  async autoLinkProjectIfUnlinked(
    orgId: string,
    project: Pick<ProjectRow, "id" | "owner" | "repo" | "githubInstallationId">,
    fetchFn?: typeof fetch,
  ): Promise<AutoLinkProjectResult> {
    if (project.githubInstallationId || !this.isEnabled()) {
      return { status: "no_matching_installation" };
    }

    const found = await this.findMatchingInstallationForRepo(orgId, project.owner, project.repo, fetchFn);
    if (found.status !== "matched") {
      return found;
    }

    const now = new Date(this.nowMs());
    const updated = await this.dbScope.forOrg(orgId).transaction(async (tx) => {
      const linked = await tx
        .update(projects)
        .set({ githubInstallationId: found.installation.id, updatedAt: now })
        .where(
          and(
            eq(projects.orgId, orgId),
            eq(projects.id, project.id),
            isNull(projects.githubInstallationId),
          ),
        )
        .returning({ id: projects.id });
      for (const row of linked) {
        await syncPrimaryRepoInstallation(tx, orgId, row.id, found.installation.id);
      }
      return linked;
    });

    if (updated.length > 0) {
      this.onOrgInvalidated?.(orgId);
    }

    return { status: "linked", installation: found.installation };
  }

  async listInstallationRepos(installationId: string, fetchFn?: typeof fetch): Promise<GitHubRepoOption[]> {
    const fetchImpl = fetchFn ?? this.fetchFn;
    const token = await this.getInstallationToken(installationId, undefined, fetchImpl);
    const repos: GitHubRepoOption[] = [];

    for (let page = 1; page <= 20; page++) {
      const res = await fetchImpl(`${GITHUB_API_URL}/installation/repositories?per_page=100&page=${page}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "sdlc-ai",
        },
      });
      if (!res.ok) {
        throw new HttpError(502, `Failed to list GitHub App repositories (${res.status})`);
      }

      const parsed = InstallationRepositoriesResponseSchema.safeParse((await res.json()) as unknown);
      if (!parsed.success) {
        throw new HttpError(502, "Unexpected response from GitHub /installation/repositories");
      }

      for (const r of parsed.data.repositories) {
        repos.push({
          id: r.id,
          owner: r.owner.login,
          repo: r.name,
          fullName: r.full_name,
          defaultBranch: r.default_branch,
          private: r.private,
        });
      }

      if (
        parsed.data.repositories.length < 100 ||
        (parsed.data.total_count !== undefined && repos.length >= parsed.data.total_count)
      ) {
        break;
      }
    }

    return repos;
  }

  invalidateInstallationCache(installationId: string): void {
    const prefix = `${installationId}:`;
    for (const key of this.tokenCache.keys()) {
      if (key.startsWith(prefix)) {
        this.tokenCache.delete(key);
      }
    }
  }

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!this.webhookSecret || !signatureHeader) {
      return false;
    }
    const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
    if (!match?.[1]) {
      return false;
    }
    const expectedHex = createHmac("sha256", this.webhookSecret).update(rawBody).digest("hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const actualBuf = Buffer.from(match[1], "hex");
    if (expectedBuf.length !== actualBuf.length) {
      return false;
    }
    return timingSafeEqual(expectedBuf, actualBuf);
  }

  async handleWebhook(event: string, payload: unknown): Promise<void> {
    if (event === "installation") {
      const parsed = InstallationWebhookSchema.safeParse(payload);
      if (!parsed.success) return;

      const installationIdStr = String(parsed.data.installation.id);
      const action = parsed.data.action;
      const now = new Date(this.nowMs());

      const result = await this.dbScope.system().transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(githubInstallations)
          .where(eq(githubInstallations.installationId, installationIdStr))
          .limit(1);
        if (!existing) return null;

        if (action === "deleted") {
          await tx
            .delete(githubInstallations)
            .where(eq(githubInstallations.id, existing.id));
          return { orgId: existing.orgId, installation: null };
        }

        if (action === "suspend") {
          const suspendedAt = parsed.data.installation.suspended_at
            ? new Date(parsed.data.installation.suspended_at)
            : now;
          await tx
            .update(githubInstallations)
            .set({ suspendedAt, updatedAt: now })
            .where(eq(githubInstallations.id, existing.id));
          return { orgId: existing.orgId, installation: null };
        }

        if (action === "unsuspend") {
          const [updated] = await tx
            .update(githubInstallations)
            .set({ suspendedAt: null, updatedAt: now })
            .where(eq(githubInstallations.id, existing.id))
            .returning();
          return { orgId: existing.orgId, installation: updated ?? null };
        }

        if (parsed.data.installation.repository_selection) {
          const [updated] = await tx
            .update(githubInstallations)
            .set({
              repositorySelection: parsed.data.installation.repository_selection,
              updatedAt: now,
            })
            .where(eq(githubInstallations.id, existing.id))
            .returning();
          return { orgId: existing.orgId, installation: updated ?? existing };
        }

        return { orgId: existing.orgId, installation: existing };
      });

      this.invalidateInstallationCache(installationIdStr);
      if (result) {
        if (result.installation && !result.installation.suspendedAt) {
          try {
            await this.autoLinkProjectsForInstallation(result.installation);
          } catch {
            // Best-effort auto-linking; never fail webhook handling.
          }
        }
        this.onOrgInvalidated?.(result.orgId);
      }
      return;
    }

    if (event === "installation_repositories") {
      const parsed = InstallationRepositoriesWebhookSchema.safeParse(payload);
      if (!parsed.success) return;

      const installationIdStr = String(parsed.data.installation.id);
      const selection =
        parsed.data.repository_selection ?? parsed.data.installation.repository_selection;
      const now = new Date(this.nowMs());

      const result = await this.dbScope.system().transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(githubInstallations)
          .where(eq(githubInstallations.installationId, installationIdStr))
          .limit(1);
        if (!existing) return null;

        if (selection) {
          const [updated] = await tx
            .update(githubInstallations)
            .set({ repositorySelection: selection, updatedAt: now })
            .where(eq(githubInstallations.id, existing.id))
            .returning();
          return { orgId: existing.orgId, installation: updated ?? existing };
        }
        return { orgId: existing.orgId, installation: existing };
      });

      this.invalidateInstallationCache(installationIdStr);
      if (result) {
        if (result.installation && !result.installation.suspendedAt) {
          try {
            await this.autoLinkProjectsForInstallation(result.installation);
          } catch {
            // Best-effort auto-linking; never fail webhook handling.
          }
        }
        this.onOrgInvalidated?.(result.orgId);
      }
    }
  }
}

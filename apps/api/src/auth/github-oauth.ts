import { randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { OrgSlugSchema, slugifyOrg } from "@sdlc-ai/shared";
import type { TenantVault } from "../crypto/vault.js";
import { orgMembers, organizations, users, type OrganizationRow, type UserRow } from "../db/schema.js";
import type { DbScope, DbTx } from "../db/tenant.js";
import { HttpError } from "../errors.js";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_URL = "https://api.github.com";

const TokenResponseSchema = z.object({
  access_token: z.string().min(1).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const GitHubUserSchema = z.object({
  id: z.union([z.number().int(), z.string().min(1)]),
  login: z.string().min(1),
  name: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});

const GitHubEmailSchema = z.object({
  email: z.string().min(1),
  primary: z.boolean().optional(),
  verified: z.boolean(),
});

export interface GitHubProfile {
  githubId: string;
  githubLogin: string;
  name: string;
  email: string | null;
  verifiedEmails: string[];
  avatarUrl: string | null;
}

export function buildGitHubAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("scope", "read:user user:email");
  return url.toString();
}

export async function exchangeCodeForToken(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri?: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const fetchImpl = input.fetchFn ?? fetch;
  const body: Record<string, string> = {
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
  };
  if (input.redirectUri) {
    body.redirect_uri = input.redirectUri;
  }

  const res = await fetchImpl(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "sdlc-ai",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new HttpError(502, `GitHub OAuth token exchange failed (${res.status})`);
  }

  const json = TokenResponseSchema.safeParse((await res.json()) as unknown);
  if (!json.success) {
    throw new HttpError(502, "Unexpected response from GitHub OAuth token endpoint");
  }
  if (json.data.error || !json.data.access_token) {
    const detail = json.data.error_description ?? json.data.error ?? "missing access_token";
    throw new HttpError(400, `GitHub OAuth error: ${detail}`);
  }
  return json.data.access_token;
}

export async function fetchGitHubProfile(input: {
  accessToken: string;
  fetchFn?: typeof fetch;
}): Promise<GitHubProfile> {
  const fetchImpl = input.fetchFn ?? fetch;
  const headers = {
    Authorization: `Bearer ${input.accessToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "sdlc-ai",
  };

  const [userRes, emailsRes] = await Promise.all([
    fetchImpl(`${GITHUB_API_URL}/user`, { headers }),
    fetchImpl(`${GITHUB_API_URL}/user/emails`, { headers }),
  ]);

  if (!userRes.ok) {
    throw new HttpError(502, `Failed to fetch GitHub user profile (${userRes.status})`);
  }

  const parsedUser = GitHubUserSchema.safeParse((await userRes.json()) as unknown);
  if (!parsedUser.success) {
    throw new HttpError(502, "Invalid GitHub user profile payload");
  }

  let verifiedEmails: string[] = [];
  let primaryVerifiedEmail: string | null = null;

  if (emailsRes.ok) {
    const parsedEmails = z.array(GitHubEmailSchema).safeParse((await emailsRes.json()) as unknown);
    if (parsedEmails.success) {
      const verified = parsedEmails.data.filter((entry) => entry.verified);
      verifiedEmails = [
        ...new Set(verified.map((entry) => entry.email.trim().toLowerCase()).filter(Boolean)),
      ];
      const primary = verified.find((entry) => entry.primary);
      primaryVerifiedEmail = primary
        ? primary.email.trim().toLowerCase()
        : (verifiedEmails[0] ?? null);
    }
  } else if (emailsRes.status >= 500) {
    throw new HttpError(502, `Failed to fetch GitHub user emails (${emailsRes.status})`);
  }

  const fallbackEmail = parsedUser.data.email ? parsedUser.data.email.trim().toLowerCase() : null;

  return {
    githubId: String(parsedUser.data.id),
    githubLogin: parsedUser.data.login,
    name: parsedUser.data.name?.trim() || parsedUser.data.login,
    email: primaryVerifiedEmail ?? fallbackEmail,
    verifiedEmails,
    avatarUrl: parsedUser.data.avatar_url ?? null,
  };
}

async function allocateUniqueOrgSlug(tx: DbTx, baseLogin: string): Promise<string> {
  const base = slugifyOrg(baseLogin);
  const candidates = [base];
  for (let i = 2; i <= 10; i++) {
    const suffix = `-${i}`;
    candidates.push(`${base.slice(0, 48 - suffix.length).replace(/-+$/g, "")}${suffix}`);
  }

  for (const candidate of candidates) {
    if (!OrgSlugSchema.safeParse(candidate).success) continue;
    const [existing] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.slug, candidate))
      .limit(1);
    if (!existing) return candidate;
  }

  const rand = randomBytes(3).toString("hex");
  const suffix = `-${rand}`;
  return `${base.slice(0, 48 - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

export async function upsertUserAndPersonalOrg(input: {
  profile: GitHubProfile;
  dbScope: DbScope;
  vault: TenantVault;
}): Promise<{ user: UserRow; org: OrganizationRow; createdPersonalOrg: boolean }> {
  const now = new Date();
  const { encryptedDek, dekVersion } = await input.vault.generateWrappedDek();
  const normalizedVerifiedEmails = [
    ...new Set(input.profile.verifiedEmails.map((email) => email.trim().toLowerCase()).filter(Boolean)),
  ];

  return input.dbScope.system().transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        githubId: input.profile.githubId,
        githubLogin: input.profile.githubLogin,
        name: input.profile.name,
        email: input.profile.email,
        verifiedEmails: normalizedVerifiedEmails,
        avatarUrl: input.profile.avatarUrl,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: users.githubId,
        set: {
          githubLogin: input.profile.githubLogin,
          name: input.profile.name,
          email: input.profile.email,
          verifiedEmails: normalizedVerifiedEmails,
          avatarUrl: input.profile.avatarUrl,
          updatedAt: now,
        },
      })
      .returning();

    if (!user) {
      throw new Error("Failed to upsert user");
    }

    const existingMembership = await tx
      .select({ org: organizations })
      .from(orgMembers)
      .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
      .where(eq(orgMembers.userId, user.id))
      .orderBy(asc(orgMembers.createdAt))
      .limit(1);

    if (existingMembership[0]) {
      return {
        user,
        org: existingMembership[0].org,
        createdPersonalOrg: false,
      };
    }

    const slug = await allocateUniqueOrgSlug(tx, input.profile.githubLogin);
    const [org] = await tx
      .insert(organizations)
      .values({
        slug,
        name: input.profile.name || input.profile.githubLogin,
        isPersonal: true,
        encryptedDek,
        dekVersion,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!org) {
      throw new Error("Failed to create personal organization");
    }

    await tx.insert(orgMembers).values({
      orgId: org.id,
      userId: user.id,
      role: "owner",
      createdAt: now,
      updatedAt: now,
    });

    return {
      user,
      org,
      createdPersonalOrg: true,
    };
  });
}

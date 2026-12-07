import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  API_PATHS,
  AcceptInvitationResponseSchema,
  AuthMeResponseSchema,
  CreateOrgInvitationSchema,
  CreateOrganizationSchema,
  DevLoginSchema,
  GitHubInstallationReposResponseSchema,
  InstallUrlResponseSchema,
  McpOAuthApproveInputSchema,
  McpOAuthAuthorizeContextResponseSchema,
  McpOAuthGrantDtoSchema,
  McpOAuthGrantsListResponseSchema,
  McpTokenDtoSchema,
  OrgSecretsListResponseSchema,
  ProjectSettingsSchema,
  StartE2eRunSchema,
  SteerTaskSchema,
  SwitchOrgSchema,
  TestConnectionSchema,
  UpdateOrgMemberRoleSchema,
  UpdateOrganizationSchema,
  parseGitHubRef,
} from "./api.js";
import { ProjectConfigV3Schema } from "./config.js";
import { SseMessageSchema } from "./domain.js";

describe("parseGitHubRef", () => {
  it("parses plain numeric issue/PR references", () => {
    assert.equal(parseGitHubRef("42"), 42);
    assert.equal(parseGitHubRef("#42"), 42);
    assert.equal(parseGitHubRef("  #123  "), 123);
  });

  it("parses valid github.com and www.github.com issue and PR URLs", () => {
    assert.equal(parseGitHubRef("https://github.com/owner/repo/issues/5"), 5);
    assert.equal(parseGitHubRef("https://github.com/owner/repo/pull/19"), 19);
    assert.equal(parseGitHubRef("http://www.github.com/owner/repo/pull/21/files?w=1#diff"), 21);
  });

  it("rejects lookalike hosts, embedded github.com paths, and non-http protocols", () => {
    assert.equal(parseGitHubRef("https://evil.example/github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("https://notgithub.com/o/r/pull/5"), null);
    assert.equal(parseGitHubRef("https://github.com.evil.example/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("javascript:github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("https://github.com/o/r/commits/123"), null);
  });
});

describe("multi-tenant auth & organization contracts", () => {
  const sampleOrg = {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "acme-corp",
    name: "Acme Corp",
    isPersonal: false,
    role: "owner" as const,
    maxConcurrentTasks: 4,
    createdAt: "2026-01-01T00:00:00Z",
  };

  it("validates AuthMeResponseSchema and auth mutation schemas", () => {
    const me = AuthMeResponseSchema.parse({
      user: {
        id: "22222222-2222-4222-8222-222222222222",
        githubLogin: "octocat",
        name: "Octo Cat",
        email: "octo@example.com",
        avatarUrl: null,
      },
      activeOrg: sampleOrg,
      orgs: [sampleOrg],
      authMode: "dev",
      githubOAuthEnabled: false,
      githubAppEnabled: true,
    });
    assert.equal(me.activeOrg.slug, "acme-corp");
    assert.equal(me.authMode, "dev");

    assert.equal(SwitchOrgSchema.safeParse({ orgId: sampleOrg.id }).success, true);
    assert.equal(SwitchOrgSchema.safeParse({ orgId: "not-a-uuid" }).success, false);

    assert.equal(
      DevLoginSchema.parse({ githubLogin: " dev-user ", orgSlug: "team-alpha" }).githubLogin,
      "dev-user",
    );
    assert.equal(DevLoginSchema.safeParse({ githubLogin: "dev", orgSlug: "admin" }).success, false);
  });

  it("validates organization, member, invitation, org secrets, and GitHub App schemas", () => {
    const created = CreateOrganizationSchema.parse({ name: "  My Org  ", slug: "my-org" });
    assert.equal(created.name, "My Org");
    assert.equal(CreateOrganizationSchema.safeParse({ name: "Bad", slug: "login" }).success, false);

    assert.equal(UpdateOrganizationSchema.safeParse({}).success, false);
    assert.equal(UpdateOrganizationSchema.safeParse({ maxConcurrentTasks: 6 }).success, true);

    const invite = CreateOrgInvitationSchema.parse({});
    assert.equal(invite.role, "member");
    assert.equal(invite.expiresInDays, 7);

    assert.equal(UpdateOrgMemberRoleSchema.parse({ role: "admin" }).role, "admin");
    assert.equal(AcceptInvitationResponseSchema.parse({ org: sampleOrg }).org.id, sampleOrg.id);

    const secrets = OrgSecretsListResponseSchema.parse({
      secrets: [{ name: "OPENAI_API_KEY", hint: "sk-...99", updatedAt: "2026-01-01T00:00:00Z" }],
      dekVersion: 1,
    });
    assert.equal(secrets.dekVersion, 1);

    assert.equal(InstallUrlResponseSchema.parse({ url: "https://github.com/apps/sdlc/installations/new" }).url.length > 0, true);
    const repos = GitHubInstallationReposResponseSchema.parse({
      repos: [{ id: 1, owner: "acme", repo: "app", fullName: "acme/app", defaultBranch: "main", private: true }],
    });
    assert.equal(repos.repos[0]?.fullName, "acme/app");
  });

  it("validates tenant-scoped ProjectSettingsSchema, TestConnectionSchema, McpTokenDtoSchema, SseMessageSchema, and API_PATHS", () => {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "app", name: "App" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING" },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
      ],
    });

    const settings = ProjectSettingsSchema.parse({
      project: {
        id: "33333333-3333-4333-8333-333333333333",
        orgId: sampleOrg.id,
        slug: "web",
        previewSlug: "web-a1b2c3",
        name: "Web",
        owner: "acme",
        repo: "web",
        defaultBranch: "main",
        config,
        configHash: "abc",
        maxConcurrentTasks: 3,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      github: { ok: true, login: "acme" },
      fakes: true,
    });
    assert.equal(settings.orgActiveTaskCount, 0);
    assert.equal(settings.maxOrgConcurrentTasks, 4);
    assert.deepEqual(settings.orgSecrets, []);
    assert.equal(settings.githubInstallation, null);

    assert.equal(
      TestConnectionSchema.safeParse({
        owner: "acme",
        repo: "web",
        githubInstallationId: "44444444-4444-4444-8444-444444444444",
      }).success,
      true,
    );

    const token = McpTokenDtoSchema.parse({
      id: "tok-1",
      orgId: sampleOrg.id,
      name: "ci",
      tokenPrefix: "sdlc_1234",
      role: "write",
      projectIds: null,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(token.orgId, sampleOrg.id);

    const eventSse = SseMessageSchema.parse({
      kind: "event",
      orgId: sampleOrg.id,
      projectId: "proj-1",
      event: {
        id: "ev-1",
        taskId: "t-1",
        type: "TASK_CREATED",
        payload: {},
        createdAt: "2026-01-01T00:00:00Z",
      },
    });
    assert.equal(eventSse.orgId, sampleOrg.id);

    assert.equal(API_PATHS.authMe, "/auth/me");
    assert.equal(API_PATHS.orgGitHubAppInstallUrl("org/1"), "/orgs/org%2F1/github-app/install-url");
    assert.equal(API_PATHS.acceptInvitation("tok/1"), "/invitations/tok%2F1/accept");
    assert.equal(API_PATHS.projectE2eRuns("my-proj"), "/projects/my-proj/e2e-runs");
    assert.equal(API_PATHS.e2eRun("run-1"), "/e2e-runs/run-1");
    assert.equal(API_PATHS.oauthRegister, "/oauth/register");
    assert.equal(API_PATHS.oauthToken, "/oauth/token");
    assert.equal(API_PATHS.oauthRevoke, "/oauth/revoke");
    assert.equal(API_PATHS.oauthAuthorizeContext, "/oauth/authorize/context");
    assert.equal(API_PATHS.oauthAuthorizeApprove, "/oauth/authorize/approve");
    assert.equal(API_PATHS.oauthGrants, "/oauth/grants");
    assert.equal(API_PATHS.revokeOauthGrant("grant/1"), "/oauth/grants/grant%2F1");

    const ctx = McpOAuthAuthorizeContextResponseSchema.parse({
      clientId: "sdlc_client_1",
      clientName: "Claude Code",
      redirectUri: "http://127.0.0.1:4321/callback",
      state: "xyz",
      scope: "mcp:write",
      resource: "https://sdlc.example.com/mcp",
      requestedRole: "write",
    });
    assert.equal(ctx.requestedRole, "write");

    const approve = McpOAuthApproveInputSchema.parse({
      clientId: "sdlc_client_1",
      redirectUri: "http://127.0.0.1:4321/callback",
      codeChallenge: "abc123",
      codeChallengeMethod: "S256",
      orgId: sampleOrg.id,
      role: "admin",
      projectIds: null,
    });
    assert.equal(approve.codeChallengeMethod, "S256");

    const grant = McpOAuthGrantDtoSchema.parse({
      id: "11111111-1111-4111-8111-111111111111",
      orgId: sampleOrg.id,
      userId: "22222222-2222-4222-8222-222222222222",
      clientId: "sdlc_client_1",
      clientName: "Claude Code",
      role: "write",
      projectIds: null,
      accessTokenExpiresAt: "2026-01-01T01:00:00Z",
      refreshTokenExpiresAt: "2026-01-31T00:00:00Z",
      lastUsedAt: null,
      revokedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(McpOAuthGrantsListResponseSchema.parse({ grants: [grant] }).grants.length, 1);
  });

  it("validates StartE2eRunSchema and rejects unsafe refs/specPaths", () => {
    const parsed = StartE2eRunSchema.parse({
      ref: "feature/checkout",
      componentId: "web",
      grep: "@smoke",
      specPaths: ["e2e/checkout.spec.ts"],
      capture: { video: "on", trace: "off", htmlReport: true },
      postPrComment: true,
      timeoutSec: 900,
    });
    assert.equal(parsed.ref, "feature/checkout");
    assert.equal(parsed.capture?.video, "on");

    assert.equal(StartE2eRunSchema.safeParse({ ref: "main; rm -rf /" }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ ref: "-rf" }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ commitSha: "not-a-sha" }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ specPaths: ["../secrets.txt"] }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ specPaths: ["/etc/passwd"] }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ specPaths: ["--config=evil.ts"] }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ specPaths: ["a.spec.ts; id"] }).success, false);
    assert.equal(StartE2eRunSchema.safeParse({ grep: "foo\nbar" }).success, false);
  });

  it("validates SteerTaskSchema delivery/skill options and agent_chat SSE messages", () => {
    const legacySteer = SteerTaskSchema.parse({ message: "Fix lint", pauseFirst: true });
    assert.equal(legacySteer.delivery, undefined);

    const chatSteer = SteerTaskSchema.parse({
      message: "Use TDD",
      delivery: "steer",
      skill: "tdd",
      skillKind: "skill",
    });
    assert.equal(chatSteer.delivery, "steer");
    assert.equal(chatSteer.skill, "tdd");

    const sse = SseMessageSchema.parse({
      kind: "agent_chat",
      orgId: sampleOrg.id,
      projectId: "proj-1",
      taskId: "task-1",
      item: {
        id: "item-1",
        taskId: "task-1",
        agentRunId: "run-1",
        seq: 1,
        kind: "assistant",
        text: "Working on it",
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:00:00Z",
      },
      truncated: false,
    });
    assert.equal(sse.kind, "agent_chat");
  });
});

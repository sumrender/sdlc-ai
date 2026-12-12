import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_IMAGE, ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import type { GitHubInstallationRow, ProjectRow } from "../db/schema.js";
import type { DbExecutor, DbScope, DbTx } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import type { VcsConnectionStatus, VcsProvider } from "../ports.js";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";
process.env.SECRETS_ENCRYPTION_KEY ??= randomBytes(32).toString("hex");

const { EnvKekProvider } = await import("../crypto/secrets.js");
const { TenantVault } = await import("../crypto/vault.js");
const { ProjectRegistry, computeConfigSignature } = await import("./project-registry.js");

const now = new Date("2026-01-01T00:00:00.000Z");
const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const alphaConfig = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: { image: "alpha-sandbox:v1" },
  agent: { models: { developer: "alpha-dev", fast: "alpha-fast" } },
  components: [{ id: "api", name: "API" }],
  deployTargets: [
    {
      id: "render-api",
      name: "Render API",
      componentId: "api",
      provider: "render",
      config: { serviceId: "srv-alpha", url: "https://alpha.example" },
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
    { id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["render-api"] },
  ],
});

const betaConfig = ProjectConfigV3Schema.parse({
  version: 3,
  components: [{ id: "worker", name: "Worker" }],
  deployTargets: [
    {
      id: "cf-worker",
      name: "Cloudflare Worker",
      componentId: "worker",
      provider: "cloudflare-worker",
      config: { workerName: "beta-worker", url: "https://beta.example" },
    },
    {
      id: "health-check",
      name: "Health Check",
      componentId: "worker",
      provider: "http-health",
      config: { healthUrl: "https://beta.example/health" },
    },
  ],
  pipeline: [
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
    { id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["cf-worker", "health-check"] },
  ],
});

const PROJECTS: Record<string, ProjectRow> = {
  alpha: {
    id: "11111111-1111-1111-1111-111111111111",
    orgId: ORG_A,
    slug: "alpha",
    previewSlug: "alpha",
    name: "Alpha",
    owner: "org-a",
    repo: "alpha-repo",
    githubInstallationId: null,
    defaultBranch: "main",
    config: alphaConfig,
    configHash: hashProjectConfig(alphaConfig),
    maxConcurrentTasks: 3,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  },
  beta: {
    id: "22222222-2222-2222-2222-222222222222",
    orgId: ORG_B,
    slug: "beta",
    previewSlug: "beta",
    name: "Beta",
    owner: "org-b",
    repo: "beta-repo",
    githubInstallationId: null,
    defaultBranch: "develop",
    config: betaConfig,
    configHash: hashProjectConfig(betaConfig),
    maxConcurrentTasks: 2,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  },
};

function makeInstallation(overrides: Partial<GitHubInstallationRow> = {}): GitHubInstallationRow {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    orgId: ORG_A,
    installationId: "123456",
    accountLogin: "acme-org",
    accountType: "Organization",
    accountAvatarUrl: null,
    repositorySelection: "selected",
    suspendedAt: null,
    installedByUserId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createFakeOrgExecutor(encryptedDek: string, dekVersion = 1): DbExecutor {
  const executor = {
    async execute() {
      return [];
    },
    select() {
      const builder = {
        from() {
          return builder;
        },
        where() {
          return builder;
        },
        for() {
          return builder;
        },
        limit() {
          return builder;
        },
        then<TResult1 = Array<{ encryptedDek: string; dekVersion: number }>, TResult2 = never>(
          onfulfilled?: ((value: Array<{ encryptedDek: string; dekVersion: number }>) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): Promise<TResult1 | TResult2> {
          return Promise.resolve([{ encryptedDek, dekVersion }]).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
  };
  return executor as unknown as DbExecutor;
}

describe("ProjectRegistry multi-tenant isolation, vault decryption & VCS token resolution", () => {
  it("requires dbScope unless custom resolveProject and secret hooks are provided", () => {
    assert.throws(
      () =>
        new ProjectRegistry({
          fakes: false,
          env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
        }),
      /requires dbScope/,
    );
  });

  it("isolates projects by orgId, deployProvidersByTargetId, images, and models", async () => {
    const projectSecretsById: Record<string, Record<string, string>> = {
      [PROJECTS.alpha!.id]: { GITHUB_TOKEN: "ghp_alpha", RENDER_API_KEY: "rnd_alpha" },
      [PROJECTS.beta!.id]: { CF_API_TOKEN: "cf_beta", CF_ACCOUNT_ID: "acct_beta" },
    };

    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async (orgId, idOrSlug) => {
        const match = Object.values(PROJECTS).find(
          (p) => p.orgId === orgId && (p.id === idOrSlug || p.slug === idOrSlug),
        );
        if (!match) throw new HttpError(404, `Project not found: ${idOrSlug}`);
        return match;
      },
      loadSecrets: async (_orgId, projectId) => projectSecretsById[projectId] ?? {},
    });

    const alpha = await registry.forProject(ORG_A, "alpha");
    assert.equal(alpha.orgId, ORG_A);
    assert.equal(alpha.deployProvidersByTargetId.get("render-api")?.id, "render");
    assert.equal(alpha.deployProvidersByTargetId.has("cf-worker"), false);
    assert.equal(alpha.sandboxImage, "alpha-sandbox:v1");
    assert.deepEqual(alpha.models, { developer: "alpha-dev", fast: "alpha-fast" });
    assert.equal(alpha.secrets.GITHUB_TOKEN, "ghp_alpha");
    assert.equal(await alpha.resolveVcsToken(), "ghp_alpha");

    const beta = await registry.forProject(ORG_B, PROJECTS.beta!.id);
    assert.equal(beta.orgId, ORG_B);
    assert.equal(beta.secrets.GITHUB_TOKEN, undefined);
    assert.equal(await beta.resolveVcsToken(), "");
    assert.equal(beta.deployProvidersByTargetId.get("cf-worker")?.id, "cloudflare-worker");
    assert.equal(beta.deployProvidersByTargetId.get("health-check")?.id, "http-health");
    assert.equal(beta.sandboxImage, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(beta.models, {
      developer: "opencode/deepseek-v4.1-flash-free",
      fast: "opencode/deepseek-v4.1-flash-free",
    });

    // Cross-org lookup fails cleanly
    await assert.rejects(
      () => registry.forProject(ORG_B, "alpha"),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
  });

  it("merges org and project secrets with project precedence using TenantVault v1 encryption", async () => {
    const kek = new EnvKekProvider({ key: process.env.SECRETS_ENCRYPTION_KEY });
    const vault = new TenantVault(kek);
    const wrappedDek = await vault.generateWrappedDek();
    const tx = createFakeOrgExecutor(wrappedDek.encryptedDek, wrappedDek.dekVersion);

    const orgSecretRows = [
      {
        name: "OPENAI_API_KEY",
        ciphertext: (await vault.encryptSecret(ORG_A, "org", "OPENAI_API_KEY", "sk-org-shared", tx)).ciphertext,
      },
      {
        name: "GITHUB_TOKEN",
        ciphertext: (await vault.encryptSecret(ORG_A, "org", "GITHUB_TOKEN", "ghp_org_default", tx)).ciphertext,
      },
    ];
    let projectSecretRows = [
      {
        name: "GITHUB_TOKEN",
        ciphertext: (
          await vault.encryptSecret(
            ORG_A,
            `project:${PROJECTS.alpha!.id}`,
            "GITHUB_TOKEN",
            "ghp_project_override",
            tx,
          )
        ).ciphertext,
      },
    ];

    const dbScope: DbScope = {
      forOrg() {
        return {
          orgId: ORG_A,
          transaction: (fn) => fn(tx as unknown as DbTx),
          query: (fn) => fn(tx as unknown as DbTx),
        };
      },
      system() {
        throw new Error("system() should not be called");
      },
    };

    const registry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      dbScope,
      vault,
      resolveProject: async () => PROJECTS.alpha!,
      loadSecretRows: async () => ({ orgSecrets: orgSecretRows, projectSecrets: projectSecretRows }),
    });

    const r1 = await registry.forProject(ORG_A, "alpha");
    assert.equal(r1.secrets.OPENAI_API_KEY, "sk-org-shared");
    assert.equal(r1.secrets.GITHUB_TOKEN, "ghp_project_override");
    assert.equal(await r1.resolveVcsToken(), "ghp_project_override");

    // Cache hit preserves runtime identity
    const r2 = await registry.forProject(ORG_A, "alpha");
    assert.equal(r1.deployProvidersByTargetId, r2.deployProvidersByTargetId);
    assert.equal(r1.configSignature, r2.configSignature);

    // Rotating project secret ciphertext changes signature and rebuilds runtime automatically
    const rotatedSig = computeConfigSignature(PROJECTS.alpha!, orgSecretRows, projectSecretRows, true);
    projectSecretRows = [
      {
        name: "GITHUB_TOKEN",
        ciphertext: (
          await vault.encryptSecret(
            ORG_A,
            `project:${PROJECTS.alpha!.id}`,
            "GITHUB_TOKEN",
            "ghp_project_rotated",
            tx,
          )
        ).ciphertext,
      },
    ];
    assert.notEqual(
      computeConfigSignature(PROJECTS.alpha!, orgSecretRows, projectSecretRows, true),
      rotatedSig,
    );

    const r3 = await registry.forProject(ORG_A, "alpha");
    assert.notEqual(r3.configSignature, r1.configSignature);
    assert.notEqual(r3.deployProvidersByTargetId, r1.deployProvidersByTargetId);
    assert.equal(r3.secrets.GITHUB_TOKEN, "ghp_project_rotated");
  });

  it("exposes repos, primaryRepo and a per-repo resolveVcsToken without changing single-repo behaviour", async () => {
    const mintCalls: Array<{ installationId: string; repoName?: string }> = [];
    const installation = makeInstallation();
    const project: ProjectRow = { ...PROJECTS.alpha!, githubInstallationId: installation.id };
    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async () => project,
      loadSecrets: async () => ({ GITHUB_TOKEN: "ghp_fallback" }),
      loadInstallation: async () => installation,
      githubApp: {
        getInstallationToken: async (installationId, repoName) => {
          mintCalls.push({ installationId, repoName });
          return "ghs_minted";
        },
      },
    });

    const runtime = await registry.forProject(ORG_A, "alpha");
    assert.equal(runtime.repos.length, 1);
    assert.equal(runtime.primaryRepo, runtime.repos[0]);
    assert.equal(runtime.primaryRepo.isPrimary, true);
    assert.equal(runtime.primaryRepo.owner, "org-a");
    assert.equal(runtime.primaryRepo.repo, "alpha-repo");
    assert.equal(runtime.primaryRepo.defaultBranch, "main");
    assert.equal(runtime.primaryRepo.githubInstallationId, installation.id);

    // No argument means primary: identical to the pre-multi-repo behaviour (repo-scoped installation token).
    assert.equal(await runtime.resolveVcsToken(), "ghs_minted");
    assert.equal(await runtime.resolveVcsToken(runtime.primaryRepo.key), "ghs_minted");
    assert.deepEqual(mintCalls, [
      { installationId: "123456", repoName: "alpha-repo" },
      { installationId: "123456", repoName: "alpha-repo" },
    ]);

    await assert.rejects(
      () => runtime.resolveVcsToken("not-a-repo"),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
  });

  it("falls back to the project GITHUB_TOKEN for a repo without an installation", async () => {
    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async () => PROJECTS.alpha!,
      loadSecrets: async () => ({ GITHUB_TOKEN: "ghp_fallback" }),
    });
    const runtime = await registry.forProject(ORG_A, "alpha");
    assert.equal(await runtime.resolveVcsToken(), "ghp_fallback");
  });

  it("includes the repo set in the config signature and rebuilds the runtime when it changes", async () => {
    const base = PROJECTS.alpha!;
    const primary = {
      id: null,
      key: "alpha-repo",
      owner: base.owner,
      repo: base.repo,
      defaultBranch: base.defaultBranch,
      githubInstallationId: null,
      isPrimary: true,
      position: 0,
    };
    const secondary = { ...primary, key: "infra", repo: "infra", isPrimary: false, position: 1 };
    const sigOne = computeConfigSignature(base, [], [], true, null, [primary]);
    const sigTwo = computeConfigSignature(base, [], [], true, null, [primary, secondary]);
    assert.notEqual(sigOne, sigTwo);
    assert.equal(computeConfigSignature(base, [], [], true, null, [primary]), sigOne);

    let repos = [primary];
    const registry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async () => base,
      loadSecrets: async () => ({}),
      loadRepos: async () => repos,
    });
    const first = await registry.forProject(ORG_A, "alpha");
    assert.equal((await registry.forProject(ORG_A, "alpha")).deployProvidersByTargetId, first.deployProvidersByTargetId);
    repos = [primary, secondary];
    const second = await registry.forProject(ORG_A, "alpha");
    assert.notEqual(second.deployProvidersByTargetId, first.deployProvidersByTargetId);
    assert.deepEqual(
      second.repos.map((r) => r.key),
      ["alpha-repo", "infra"],
    );
  });

  it("invalidateOrg evicts only projects belonging to that organization", async () => {
    const registry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async (orgId, idOrSlug) => {
        const match = Object.values(PROJECTS).find(
          (p) => p.orgId === orgId && (p.id === idOrSlug || p.slug === idOrSlug),
        );
        if (!match) throw new HttpError(404, `Project not found: ${idOrSlug}`);
        return match;
      },
      loadSecrets: async () => ({}),
    });

    const alpha1 = await registry.forProject(ORG_A, "alpha");
    const beta1 = await registry.forProject(ORG_B, "beta");

    registry.invalidateOrg(ORG_A);

    const alpha2 = await registry.forProject(ORG_A, "alpha");
    const beta2 = await registry.forProject(ORG_B, "beta");

    assert.notEqual(alpha2.deployProvidersByTargetId, alpha1.deployProvidersByTargetId);
    assert.equal(beta2.deployProvidersByTargetId, beta1.deployProvidersByTargetId);
  });

  it("resolves VCS tokens in priority order: installation token > project PAT > org PAT > fake-token > empty", async () => {
    const installation = makeInstallation();
    const projectWithInstallation: ProjectRow = {
      ...PROJECTS.alpha!,
      githubInstallationId: installation.id,
    };

    let currentProject = projectWithInstallation;
    let currentInstallation: GitHubInstallationRow | null = installation;
    let currentOrgSecrets: Array<{ name: string; ciphertext: string }> = [
      { name: "GITHUB_TOKEN", ciphertext: "ghp_org" },
    ];
    let currentProjectSecrets: Array<{ name: string; ciphertext: string }> = [
      { name: "GITHUB_TOKEN", ciphertext: "ghp_project" },
    ];
    let hasGithubApp = true;

    const createRegistry = (fakes: boolean) =>
      new ProjectRegistry({
        fakes,
        env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
        githubApp: hasGithubApp
          ? {
              getInstallationToken: async (instId, repo) => `inst-tok:${instId}:${repo ?? ""}`,
            }
          : undefined,
        resolveProject: async () => currentProject,
        loadInstallation: async () => currentInstallation,
        loadSecretRows: async () => ({
          orgSecrets: currentOrgSecrets,
          projectSecrets: currentProjectSecrets,
        }),
        decryptSecret: (ct) => ct,
      });

    // 1. Active installation + githubApp wins over PATs
    const rInst = await createRegistry(false).forProject(ORG_A, "alpha");
    assert.equal(await rInst.resolveVcsToken(), "inst-tok:123456:alpha-repo");

    // 2. Suspended installation falls back to project PAT (over org PAT)
    currentInstallation = makeInstallation({ suspendedAt: now });
    const rSuspended = await createRegistry(false).forProject(ORG_A, "alpha");
    assert.equal(await rSuspended.resolveVcsToken(), "ghp_project");

    // 3. No project PAT falls back to org PAT
    currentInstallation = null;
    currentProject = PROJECTS.alpha!;
    currentProjectSecrets = [];
    const rOrgPat = await createRegistry(false).forProject(ORG_A, "alpha");
    assert.equal(await rOrgPat.resolveVcsToken(), "ghp_org");

    // 4. No PAT in fake mode returns "fake-token"
    currentOrgSecrets = [];
    hasGithubApp = false;
    const rFake = await createRegistry(true).forProject(ORG_A, "alpha");
    assert.equal(await rFake.resolveVcsToken(), "fake-token");

    // 5. No PAT in live mode returns ""
    const rEmpty = await createRegistry(false).forProject(ORG_A, "alpha");
    assert.equal(await rEmpty.resolveVcsToken(), "");
  });

  it("tests GitHub connection using explicit token, installationId, or projectId within orgId", async () => {
    const installation = makeInstallation();
    const calls: string[] = [];

    const stubVcs: Pick<VcsProvider, "testConnection"> = {
      async testConnection(repo, token): Promise<VcsConnectionStatus> {
        calls.push(`${repo.owner}/${repo.repo}:${token}`);
        return { ok: true, login: "app-bot" };
      },
    };

    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      vcsProvider: stubVcs as VcsProvider,
      githubApp: {
        getInstallationToken: async (instId, repo) => `inst:${instId}:${repo ?? ""}`,
      },
      resolveProject: async (orgId, idOrSlug) => {
        if (orgId === ORG_A && (idOrSlug === PROJECTS.alpha!.id || idOrSlug === "alpha")) {
          return { ...PROJECTS.alpha!, githubInstallationId: installation.id };
        }
        throw new HttpError(404, `Project not found: ${idOrSlug}`);
      },
      loadInstallation: async (orgId, instId) =>
        orgId === ORG_A && instId === installation.id ? installation : null,
      loadSecrets: async () => ({ GITHUB_TOKEN: "ghp_fallback" }),
    });

    const explicit = await registry.testGitHubConnection(ORG_A, {
      owner: "org-a",
      repo: "alpha-repo",
      token: "ghp_explicit",
    });
    assert.equal(explicit.ok, true);

    const byInst = await registry.testGitHubConnection(ORG_A, {
      owner: "org-a",
      repo: "alpha-repo",
      githubInstallationId: installation.id,
    });
    assert.equal(byInst.ok, true);

    const byProject = await registry.testGitHubConnection(ORG_A, {
      owner: "org-a",
      repo: "alpha-repo",
      projectId: PROJECTS.alpha!.id,
    });
    assert.equal(byProject.ok, true);

    assert.deepEqual(calls, [
      "org-a/alpha-repo:ghp_explicit",
      "org-a/alpha-repo:inst:123456:alpha-repo",
      "org-a/alpha-repo:inst:123456:alpha-repo",
    ]);

    // Cross-org installation lookup fails with 404
    await assert.rejects(
      () =>
        registry.testGitHubConnection(ORG_B, {
          owner: "org-a",
          repo: "alpha-repo",
          githubInstallationId: installation.id,
        }),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
  });

  it("loadOrgSecrets returns {} without dbScope and decrypts org secrets with dbScope", async () => {
    const noDbRegistry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async () => PROJECTS.alpha!,
      loadSecrets: async () => ({}),
    });
    assert.deepEqual(await noDbRegistry.loadOrgSecrets(ORG_A), {});

    const kek = new EnvKekProvider({ key: process.env.SECRETS_ENCRYPTION_KEY });
    const vault = new TenantVault(kek);
    const wrappedDek = await vault.generateWrappedDek();
    const dekTx = createFakeOrgExecutor(wrappedDek.encryptedDek, wrappedDek.dekVersion);
    const encOpencode = await vault.encryptSecret(ORG_A, "org", "OPENCODE_API_KEY", "sk-org-opencode", dekTx);

    const orgSecretTx = {
      execute: async () => [],
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => [{ name: "OPENCODE_API_KEY", ciphertext: encOpencode.ciphertext }],
            limit: async () => [{ encryptedDek: wrappedDek.encryptedDek, dekVersion: wrappedDek.dekVersion }],
          }),
          for: () => ({
            limit: async () => [{ encryptedDek: wrappedDek.encryptedDek, dekVersion: wrappedDek.dekVersion }],
          }),
          limit: async () => [{ encryptedDek: wrappedDek.encryptedDek, dekVersion: wrappedDek.dekVersion }],
        }),
      }),
    };

    const dbScope: DbScope = {
      forOrg(orgId: string) {
        assert.equal(orgId, ORG_A);
        return {
          orgId,
          transaction: (fn) => fn(orgSecretTx as unknown as DbTx),
          query: (fn) => fn(orgSecretTx as unknown as DbTx),
        };
      },
      system() {
        throw new Error("system() should not be called");
      },
    };

    const withDbRegistry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      dbScope,
      vault,
    });
    assert.deepEqual(await withDbRegistry.loadOrgSecrets(ORG_A), {
      OPENCODE_API_KEY: "sk-org-opencode",
    });
  });
});

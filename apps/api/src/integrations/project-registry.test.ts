import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_IMAGE, ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { SecretCrypto } from "../crypto/secrets.js";
import type { ProjectRow } from "../db/schema.js";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";
process.env.SECRETS_ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const { ProjectRegistry, computeConfigSignature } = await import("./project-registry.js");

const now = new Date("2026-01-01T00:00:00.000Z");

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
    slug: "alpha",
    name: "Alpha",
    owner: "org-a",
    repo: "alpha-repo",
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
    slug: "beta",
    name: "Beta",
    owner: "org-b",
    repo: "beta-repo",
    defaultBranch: "develop",
    config: betaConfig,
    configHash: hashProjectConfig(betaConfig),
    maxConcurrentTasks: 2,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  },
};

describe("ProjectRegistry v3 multi-project isolation & secret rotation", () => {
  it("isolates VCS credentials, secrets, deployProvidersByTargetId, images, and models per project", async () => {
    const projectSecretsById: Record<string, Record<string, string>> = {
      [PROJECTS.alpha!.id]: { GITHUB_TOKEN: "ghp_alpha", RENDER_API_KEY: "rnd_alpha" },
      [PROJECTS.beta!.id]: { CF_API_TOKEN: "cf_beta", CF_ACCOUNT_ID: "acct_beta" },
    };

    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async (idOrSlug) => {
        const match = Object.values(PROJECTS).find((p) => p.id === idOrSlug || p.slug === idOrSlug);
        if (!match) throw new Error(`missing ${idOrSlug}`);
        return match;
      },
      loadSecrets: async (projectId) => projectSecretsById[projectId] ?? {},
    });

    const alpha = await registry.forProject("alpha");
    assert.equal(alpha.deployProvidersByTargetId.get("render-api")?.id, "render");
    assert.equal(alpha.deployProvidersByTargetId.has("cf-worker"), false);
    assert.equal(alpha.sandboxImage, "alpha-sandbox:v1");
    assert.deepEqual(alpha.models, { developer: "alpha-dev", fast: "alpha-fast" });
    assert.equal(alpha.secrets.GITHUB_TOKEN, "ghp_alpha");

    const beta = await registry.forProject(PROJECTS.beta!.id);
    assert.equal(beta.secrets.GITHUB_TOKEN, undefined);
    assert.equal(beta.deployProvidersByTargetId.get("cf-worker")?.id, "cloudflare-worker");
    assert.equal(beta.deployProvidersByTargetId.get("health-check")?.id, "http-health");
    assert.equal(beta.sandboxImage, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(beta.models, {
      developer: "opencode/muse-spark-1.3-contributor-free",
      fast: "opencode/muse-spark-1.3-contributor-free",
    });
  });

  it("invalidates cached runtime automatically when encrypted secret ciphertext changes (secret rotation)", async () => {
    const crypto = new SecretCrypto({ key: process.env.SECRETS_ENCRYPTION_KEY });
    let encryptedRows = [
      { name: "GITHUB_TOKEN", ciphertext: crypto.encrypt("ghp_v1_token").ciphertext },
    ];

    const sig1 = computeConfigSignature(PROJECTS.alpha!, encryptedRows, false);
    const rotatedRows = [
      { name: "GITHUB_TOKEN", ciphertext: crypto.encrypt("ghp_v2_token").ciphertext },
    ];
    const sig2 = computeConfigSignature(PROJECTS.alpha!, rotatedRows, false);
    assert.notEqual(sig1, sig2);

    const registry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "default-sandbox:local", MODEL_DEVELOPER: "default-dev", MODEL_FAST: "default-fast" },
      resolveProject: async () => PROJECTS.alpha!,
      loadSecretRows: async () => encryptedRows,
      decryptSecret: (ct) => crypto.decrypt(ct),
    });

    const r1 = await registry.forProject("alpha");
    const r2 = await registry.forProject("alpha");
    assert.equal(r1.deployProvidersByTargetId, r2.deployProvidersByTargetId);
    assert.equal(r1.configSignature, r2.configSignature);

    // Rotate secret ciphertext without calling invalidateProject
    encryptedRows = rotatedRows;
    const r3 = await registry.forProject("alpha");
    assert.notEqual(r3.configSignature, r1.configSignature);
    assert.notEqual(r3.deployProvidersByTargetId, r1.deployProvidersByTargetId);

    // Explicit invalidateProject also forces rebuild
    registry.invalidateProject(PROJECTS.alpha!.id);
    const r4 = await registry.forProject("alpha");
    assert.notEqual(r4.deployProvidersByTargetId, r3.deployProvidersByTargetId);
  });
});

import { createHash } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import {
  DEFAULT_RUNTIME_IMAGE,
  ProjectConfigV3Schema,
  type DeployProviderKind,
  type ProjectConfigV3,
  type TestConnectionInput,
} from "@sdlc-ai/shared";
import { secretCrypto } from "../crypto/secrets.js";
import { db } from "../db/index.js";
import { projectSecrets, projects, type ProjectRow } from "../db/schema.js";
import type { Env } from "../env.js";
import { HttpError } from "../errors.js";
import { FakeDeployProvider, FakeVcsProvider } from "../fakes/index.js";
import type { DeployProvider, VcsConnectionStatus, VcsProvider } from "../ports.js";
import { CloudflareDeployProvider } from "./cloudflare.js";
import { GitHubActionsDeployProvider } from "./github-actions.js";
import { GitHubVcsProvider } from "./github.js";
import { HttpHealthDeployProvider } from "./http-health.js";
import { RenderDeployProvider } from "./render.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EncryptedSecretRow {
  name: string;
  ciphertext: string;
}

export interface ProjectRuntime {
  project: ProjectRow;
  config: ProjectConfigV3;
  configSignature: string;
  vcs: VcsProvider;
  deployProvidersByTargetId: Map<string, DeployProvider>;
  secrets: Record<string, string>;
  models: { developer: string; fast: string };
  sandboxImage: string;
}

export interface ProjectRegistryOptions {
  fakes: boolean;
  env: Pick<Env, "SANDBOX_IMAGE" | "MODEL_DEVELOPER" | "MODEL_FAST">;
  resolveProject?: (idOrSlug: string) => Promise<ProjectRow>;
  loadSecretRows?: (projectId: string) => Promise<EncryptedSecretRow[]>;
  /** Test convenience hook when providing plaintext secrets directly without ciphertext rows. */
  loadSecrets?: (projectId: string) => Promise<Record<string, string>>;
  decryptSecret?: (ciphertext: string) => string;
  vcsProvider?: VcsProvider;
  onFakeVcs?: (projectId: string, vcs: FakeVcsProvider) => void;
}

async function defaultResolveProject(idOrSlug: string): Promise<ProjectRow> {
  const [row] = await db
    .select()
    .from(projects)
    .where(UUID_RE.test(idOrSlug) ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug))
    .limit(1);
  if (!row) {
    throw new HttpError(404, `Project not found: ${idOrSlug}`);
  }
  return row;
}

async function defaultLoadSecretRows(projectId: string): Promise<EncryptedSecretRow[]> {
  return db
    .select({ name: projectSecrets.name, ciphertext: projectSecrets.ciphertext })
    .from(projectSecrets)
    .where(eq(projectSecrets.projectId, projectId))
    .orderBy(asc(projectSecrets.name));
}

export function computeConfigSignature(
  project: Pick<ProjectRow, "slug" | "owner" | "repo" | "defaultBranch" | "configHash">,
  secretRows: readonly EncryptedSecretRow[],
  fakes: boolean,
): string {
  const sortedSecrets = [...secretRows].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.ciphertext < b.ciphertext ? -1 : a.ciphertext > b.ciphertext ? 1 : 0,
  );
  const hash = createHash("sha256");
  hash.update(project.configHash);
  hash.update("\0");
  hash.update(project.slug);
  hash.update("\0");
  hash.update(project.owner);
  hash.update("/");
  hash.update(project.repo);
  hash.update("@");
  hash.update(project.defaultBranch);
  hash.update("\0");
  hash.update(fakes ? "fakes" : "live");
  for (const row of sortedSecrets) {
    hash.update("\0");
    hash.update(row.name);
    hash.update("=");
    hash.update(row.ciphertext);
  }
  return hash.digest("hex");
}

function createLiveDeployProvider(kind: DeployProviderKind): DeployProvider {
  switch (kind) {
    case "cloudflare-worker":
      return new CloudflareDeployProvider();
    case "render":
      return new RenderDeployProvider();
    case "github-actions":
      return new GitHubActionsDeployProvider();
    case "http-health":
      return new HttpHealthDeployProvider();
  }
}

export class ProjectRegistry {
  private readonly cache = new Map<string, Omit<ProjectRuntime, "project">>();
  private readonly resolveProject: (idOrSlug: string) => Promise<ProjectRow>;
  private readonly loadSecretRows?: (projectId: string) => Promise<EncryptedSecretRow[]>;
  private readonly loadPlainSecrets?: (projectId: string) => Promise<Record<string, string>>;
  private readonly liveVcs: VcsProvider;

  constructor(private readonly options: ProjectRegistryOptions) {
    this.resolveProject = options.resolveProject ?? defaultResolveProject;
    this.loadSecretRows = options.loadSecretRows ?? (options.loadSecrets ? undefined : defaultLoadSecretRows);
    this.loadPlainSecrets = options.loadSecrets;
    this.liveVcs = options.vcsProvider ?? new GitHubVcsProvider();
  }

  async forProject(idOrSlug: string): Promise<ProjectRuntime> {
    const project = await this.resolveProject(idOrSlug);
    const { secretRows, secrets } = await this.readProjectSecrets(project.id);
    const configSignature = computeConfigSignature(project, secretRows, this.options.fakes);

    const cached = this.cache.get(project.id);
    if (cached && cached.configSignature === configSignature) {
      return { project, ...cached };
    }

    const runtime = this.buildRuntime(project, secrets, configSignature);
    this.cache.set(project.id, runtime);
    return { project, ...runtime };
  }

  invalidateProject(projectId: string): void {
    this.cache.delete(projectId);
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  async testGitHubConnection(input: TestConnectionInput): Promise<VcsConnectionStatus> {
    if (this.options.fakes) {
      return { ok: true, login: "fake-bot" };
    }
    let token = input.token;
    if (!token && input.projectId) {
      const runtime = await this.forProject(input.projectId);
      token = runtime.secrets.GITHUB_TOKEN;
    }
    if (!token) {
      return { ok: false, error: "Provide a GitHub token to test the connection." };
    }
    return this.liveVcs.testConnection({ owner: input.owner, repo: input.repo }, token);
  }

  private async readProjectSecrets(
    projectId: string,
  ): Promise<{ secretRows: EncryptedSecretRow[]; secrets: Record<string, string> }> {
    if (this.loadSecretRows) {
      const rows = await this.loadSecretRows(projectId);
      const decrypt = this.options.decryptSecret ?? ((ct: string) => secretCrypto.decrypt(ct));
      const secrets: Record<string, string> = {};
      for (const row of rows) {
        secrets[row.name] = decrypt(row.ciphertext);
      }
      return { secretRows: rows, secrets };
    }

    const plain = (await this.loadPlainSecrets?.(projectId)) ?? {};
    const syntheticRows: EncryptedSecretRow[] = Object.keys(plain)
      .sort()
      .map((name) => ({
        name,
        ciphertext: createHash("sha256").update(`${name}:${plain[name] ?? ""}`).digest("hex"),
      }));
    return { secretRows: syntheticRows, secrets: plain };
  }

  private buildRuntime(
    project: ProjectRow,
    secrets: Record<string, string>,
    configSignature: string,
  ): Omit<ProjectRuntime, "project"> {
    const config = ProjectConfigV3Schema.parse(project.config);
    const sandboxImage = config.runtime.image.trim() || this.options.env.SANDBOX_IMAGE || DEFAULT_RUNTIME_IMAGE;
    const models = {
      developer: config.agent.models.developer || this.options.env.MODEL_DEVELOPER,
      fast: config.agent.models.fast || this.options.env.MODEL_FAST,
    };

    const deployProvidersByTargetId = new Map<string, DeployProvider>();

    if (this.options.fakes) {
      const vcs = new FakeVcsProvider(project.owner, project.repo);
      this.options.onFakeVcs?.(project.id, vcs);
      for (const target of config.deployTargets) {
        const url =
          target.config.url ??
          target.config.healthUrl ??
          `https://${project.slug}-${target.id}.stage.example`;
        deployProvidersByTargetId.set(target.id, new FakeDeployProvider(url, target.provider));
      }
      return {
        config,
        configSignature,
        vcs,
        deployProvidersByTargetId,
        secrets,
        models,
        sandboxImage,
      };
    }

    for (const target of config.deployTargets) {
      deployProvidersByTargetId.set(target.id, createLiveDeployProvider(target.provider));
    }

    return {
      config,
      configSignature,
      vcs: this.liveVcs,
      deployProvidersByTargetId,
      secrets,
      models,
      sandboxImage,
    };
  }
}

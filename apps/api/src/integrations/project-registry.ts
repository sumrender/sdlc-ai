import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import {
  isUuid,
  DEFAULT_RUNTIME_IMAGE,
  ProjectConfigV3Schema,
  type DeployProviderKind,
  type ProjectConfigV3,
  type TestConnectionInput,
} from "@sdlc-ai/shared";
import { defaultTenantVault, type SecretScope, type TenantVault } from "../crypto/vault.js";
import { buildProjectRepos, loadProjectRepos, type ProjectRepoRecord } from "../db/repos.js";
import {
  githubInstallations,
  orgSecrets,
  projectSecrets,
  projects,
  type GitHubInstallationRow,
  type ProjectRow,
} from "../db/schema.js";
import type { DbExecutor, DbScope } from "../db/tenant.js";
import type { Env } from "../env.js";
import { HttpError } from "../errors.js";
import { FakeDeployProvider, FakeVcsProvider } from "../fakes/index.js";
import type { DeployProvider, VcsConnectionStatus, VcsProvider } from "../ports.js";
import { CloudflareDeployProvider } from "./cloudflare.js";
import { GitHubActionsDeployProvider } from "./github-actions.js";
import { GitHubVcsProvider } from "./github.js";
import { HttpHealthDeployProvider } from "./http-health.js";
import { RenderDeployProvider } from "./render.js";
import { FAKE_VCS_TOKEN } from "./vcs-token.js";

export interface EncryptedSecretRow {
  name: string;
  ciphertext: string;
}

export interface SecretRowsBundle {
  orgSecrets: EncryptedSecretRow[];
  projectSecrets: EncryptedSecretRow[];
}

export interface GitHubAppTokenProvider {
  getInstallationToken(installationId: string, repoName?: string): Promise<string>;
}

export interface ProjectRuntime {
  orgId: string;
  project: ProjectRow;
  config: ProjectConfigV3;
  configSignature: string;
  vcs: VcsProvider;
  deployProvidersByTargetId: Map<string, DeployProvider>;
  secrets: Record<string, string>;
  installation: GitHubInstallationRow | null;
  /** Non-removed repositories in merge order. Always contains exactly one primary. */
  repos: ProjectRepoRecord[];
  primaryRepo: ProjectRepoRecord;
  /** Mints a VCS token for the named repo; no argument means the primary repo. */
  resolveVcsToken(repoKey?: string): Promise<string>;
  /**
   * True when `vcs` is an in-memory fake (the registry runs in fakes mode). Callers use this instead
   * of reading `SDLC_FAKES`, so fakes stay confined to the composition root.
   */
  vcsIsFake: boolean;
  models: { developer: string; fast: string };
  sandboxImage: string;
}

export interface ProjectRegistryOptions {
  fakes: boolean;
  env: Pick<Env, "SANDBOX_IMAGE" | "MODEL_DEVELOPER" | "MODEL_FAST">;
  dbScope?: DbScope;
  vault?: TenantVault;
  githubApp?: GitHubAppTokenProvider;
  resolveProject?: (orgId: string, idOrSlug: string) => Promise<ProjectRow>;
  loadSecretRows?: (orgId: string, projectId: string) => Promise<SecretRowsBundle>;
  /** Test convenience hook when providing plaintext secrets directly without ciphertext rows. */
  loadSecrets?: (orgId: string, projectId: string) => Promise<Record<string, string>>;
  decryptSecret?: (
    ciphertext: string,
    context: { orgId: string; scope: SecretScope; name: string },
  ) => Promise<string> | string;
  loadInstallation?: (orgId: string, installationDbId: string) => Promise<GitHubInstallationRow | null>;
  /** Test hook; defaults to reading `project_repos` (or the legacy columns when no DB is configured). */
  loadRepos?: (orgId: string, project: ProjectRow) => Promise<ProjectRepoRecord[]>;
  vcsProvider?: VcsProvider;
  onFakeVcs?: (projectId: string, vcs: FakeVcsProvider) => void;
}

function sortSecretRows(rows: readonly EncryptedSecretRow[]): EncryptedSecretRow[] {
  return [...rows].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.ciphertext < b.ciphertext ? -1 : a.ciphertext > b.ciphertext ? 1 : 0,
  );
}

export function computeConfigSignature(
  project: Pick<
    ProjectRow,
    "orgId" | "slug" | "owner" | "repo" | "defaultBranch" | "configHash" | "githubInstallationId"
  >,
  orgSecretRows: readonly EncryptedSecretRow[],
  projectSecretRows: readonly EncryptedSecretRow[],
  fakes: boolean,
  installation?: Pick<GitHubInstallationRow, "installationId" | "suspendedAt"> | null,
  repos?: readonly ProjectRepoRecord[],
): string {
  const hash = createHash("sha256");
  hash.update(project.orgId);
  hash.update("\0");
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
  hash.update(project.githubInstallationId ?? "");
  hash.update("\0");
  hash.update(
    installation
      ? `${installation.installationId}:${installation.suspendedAt ? installation.suspendedAt.toISOString() : "active"}`
      : "",
  );
  hash.update("\0");
  hash.update(fakes ? "fakes" : "live");
  for (const repo of repos ?? []) {
    hash.update(
      `\0repo:${repo.key}=${repo.owner}/${repo.repo}@${repo.defaultBranch}#${repo.githubInstallationId ?? ""}:${repo.isPrimary ? "p" : "s"}${repo.position}`,
    );
  }

  for (const row of sortSecretRows(orgSecretRows)) {
    hash.update("\0org:");
    hash.update(row.name);
    hash.update("=");
    hash.update(row.ciphertext);
  }
  for (const row of sortSecretRows(projectSecretRows)) {
    hash.update("\0project:");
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
  /**
   * Whether this registry hands out in-memory fakes (VCS, deploy providers, model list) instead of
   * live integrations. Chosen once at the composition root; consumers read it here, not `SDLC_FAKES`.
   */
  get isFakes(): boolean {
    return this.options.fakes;
  }

  private readonly cache = new Map<string, Omit<ProjectRuntime, "project">>();
  private readonly vault: TenantVault;
  private readonly liveVcs: VcsProvider;

  constructor(private readonly options: ProjectRegistryOptions) {
    const hasCustomProjectAndSecrets =
      Boolean(options.resolveProject) && (Boolean(options.loadSecretRows) || Boolean(options.loadSecrets));
    if (!options.dbScope && !hasCustomProjectAndSecrets) {
      throw new Error(
        "ProjectRegistry requires dbScope unless custom resolveProject and loadSecretRows/loadSecrets hooks are provided",
      );
    }
    this.vault = options.vault ?? defaultTenantVault;
    this.liveVcs = options.vcsProvider ?? new GitHubVcsProvider();
  }

  async forProject(orgId: string, idOrSlug: string): Promise<ProjectRuntime> {
    if (!orgId) {
      throw new HttpError(400, "Organization ID is required");
    }

    return this.withOrgExecutor(orgId, async (tx) => {
      const project = await this.loadProject(orgId, idOrSlug, tx);
      const installation = project.githubInstallationId
        ? await this.readInstallation(orgId, project.githubInstallationId, tx)
        : null;
      const repos = await this.readRepos(orgId, project, tx);
      const installationsById = await this.readRepoInstallations(orgId, project, installation, repos, tx);

      if (this.options.loadSecrets && !this.options.loadSecretRows) {
        const plain = await this.options.loadSecrets(orgId, project.id);
        const syntheticProjectRows: EncryptedSecretRow[] = Object.keys(plain)
          .sort()
          .map((name) => ({
            name,
            ciphertext: createHash("sha256").update(`${name}:${plain[name] ?? ""}`).digest("hex"),
          }));
        const configSignature = computeConfigSignature(
          project,
          [],
          syntheticProjectRows,
          this.options.fakes,
          installation,
          repos,
        );
        const cached = this.cache.get(project.id);
        if (cached && cached.orgId === orgId && cached.configSignature === configSignature) {
          return { project, ...cached };
        }
        const runtime = this.buildRuntime(orgId, project, plain, installation, configSignature, repos, installationsById);
        this.cache.set(project.id, runtime);
        return { project, ...runtime };
      }

      const secretRows = await this.readSecretRows(orgId, project.id, tx);
      const configSignature = computeConfigSignature(
        project,
        secretRows.orgSecrets,
        secretRows.projectSecrets,
        this.options.fakes,
        installation,
        repos,
      );

      const cached = this.cache.get(project.id);
      if (cached && cached.orgId === orgId && cached.configSignature === configSignature) {
        return { project, ...cached };
      }

      const decryptedOrgSecrets = await this.decryptSecretRows(orgId, "org", secretRows.orgSecrets, tx);
      const decryptedProjectSecrets = await this.decryptSecretRows(
        orgId,
        `project:${project.id}`,
        secretRows.projectSecrets,
        tx,
      );
      const mergedSecrets = { ...decryptedOrgSecrets, ...decryptedProjectSecrets };

      const runtime = this.buildRuntime(
        orgId,
        project,
        mergedSecrets,
        installation,
        configSignature,
        repos,
        installationsById,
      );
      this.cache.set(project.id, runtime);
      return { project, ...runtime };
    });
  }

  invalidateProject(projectId: string): void {
    this.cache.delete(projectId);
  }

  invalidateOrg(orgId: string): void {
    for (const [projectId, runtime] of this.cache.entries()) {
      if (runtime.orgId === orgId) {
        this.cache.delete(projectId);
      }
    }
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  /**
   * Loads and decrypts organization-level secrets (for endpoints such as GET /api/models
   * that are scoped to the active organization without a selected project).
   */
  async loadOrgSecrets(orgId: string): Promise<Record<string, string>> {
    if (!orgId) {
      throw new HttpError(400, "Organization ID is required");
    }
    if (!this.options.dbScope) {
      return {};
    }
    return this.withOrgExecutor(orgId, async (tx) => {
      if (!tx) return {};
      const rows = await tx
        .select({ name: orgSecrets.name, ciphertext: orgSecrets.ciphertext })
        .from(orgSecrets)
        .where(eq(orgSecrets.orgId, orgId))
        .orderBy(asc(orgSecrets.name));
      return this.decryptSecretRows(orgId, "org", rows, tx);
    });
  }

  async testGitHubConnection(orgId: string, input: TestConnectionInput): Promise<VcsConnectionStatus> {
    if (!orgId) {
      throw new HttpError(400, "Organization ID is required");
    }

    let token = input.token;
    if (input.githubInstallationId) {
      const installation = await this.withOrgExecutor(orgId, (tx) =>
        this.readInstallation(orgId, input.githubInstallationId!, tx),
      );
      if (!installation) {
        throw new HttpError(404, `GitHub installation not found: ${input.githubInstallationId}`);
      }
      if (!token && !this.options.fakes) {
        if (installation.suspendedAt) {
          return { ok: false, error: "GitHub App installation is suspended." };
        }
        if (!this.options.githubApp) {
          return { ok: false, error: "GitHub App is not configured." };
        }
        token = await this.options.githubApp.getInstallationToken(installation.installationId, input.repo);
      }
    }

    if (input.projectId) {
      const runtime = await this.forProject(orgId, input.projectId);
      if (!token && !this.options.fakes) {
        token = await runtime.resolveVcsToken();
      }
    }

    if (this.options.fakes) {
      return { ok: true, login: "fake-bot" };
    }

    if (!token) {
      return { ok: false, error: "Select a GitHub App installation to test the connection." };
    }
    return this.liveVcs.testConnection({ owner: input.owner, repo: input.repo }, token);
  }

  private async withOrgExecutor<T>(orgId: string, fn: (tx: DbExecutor | null) => Promise<T>): Promise<T> {
    if (this.options.dbScope) {
      return this.options.dbScope.forOrg(orgId).query((tx) => fn(tx));
    }
    return fn(null);
  }

  private async loadProject(orgId: string, idOrSlug: string, tx: DbExecutor | null): Promise<ProjectRow> {
    if (this.options.resolveProject) {
      const row = await this.options.resolveProject(orgId, idOrSlug);
      if (row.orgId !== orgId) {
        throw new HttpError(404, `Project not found: ${idOrSlug}`);
      }
      return row;
    }
    if (!tx) {
      throw new Error("ProjectRegistry requires dbScope or resolveProject hook");
    }

    const [row] = await tx
      .select()
      .from(projects)
      .where(
        and(eq(projects.orgId, orgId), isUuid(idOrSlug) ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug)),
      )
      .limit(1);
    if (!row) {
      throw new HttpError(404, `Project not found: ${idOrSlug}`);
    }
    return row;
  }

  private async readRepos(orgId: string, project: ProjectRow, tx: DbExecutor | null): Promise<ProjectRepoRecord[]> {
    if (this.options.loadRepos) {
      return this.options.loadRepos(orgId, project);
    }
    // A custom `resolveProject` hook replaces DB reads (like the secret/installation hooks), so fall back
    // to the legacy columns unless `loadRepos` is also provided.
    if (!tx || this.options.resolveProject) {
      return buildProjectRepos(project, []);
    }
    return loadProjectRepos(tx, project);
  }

  /** Installation rows for every repo; the primary repo reuses the already-loaded project installation. */
  private async readRepoInstallations(
    orgId: string,
    project: ProjectRow,
    projectInstallation: GitHubInstallationRow | null,
    repos: readonly ProjectRepoRecord[],
    tx: DbExecutor | null,
  ): Promise<Map<string, GitHubInstallationRow>> {
    const byId = new Map<string, GitHubInstallationRow>();
    if (projectInstallation && project.githubInstallationId) {
      byId.set(project.githubInstallationId, projectInstallation);
    }
    for (const repo of repos) {
      if (!repo.githubInstallationId || byId.has(repo.githubInstallationId)) continue;
      const row = await this.readInstallation(orgId, repo.githubInstallationId, tx);
      if (row) byId.set(repo.githubInstallationId, row);
    }
    return byId;
  }

  private async readSecretRows(
    orgId: string,
    projectId: string,
    tx: DbExecutor | null,
  ): Promise<SecretRowsBundle> {
    if (this.options.loadSecretRows) {
      return this.options.loadSecretRows(orgId, projectId);
    }
    if (!tx) {
      throw new Error("ProjectRegistry requires dbScope or loadSecretRows hook");
    }

    const [orgRows, projectRows] = await Promise.all([
      tx
        .select({ name: orgSecrets.name, ciphertext: orgSecrets.ciphertext })
        .from(orgSecrets)
        .where(eq(orgSecrets.orgId, orgId))
        .orderBy(asc(orgSecrets.name)),
      tx
        .select({ name: projectSecrets.name, ciphertext: projectSecrets.ciphertext })
        .from(projectSecrets)
        .where(and(eq(projectSecrets.orgId, orgId), eq(projectSecrets.projectId, projectId)))
        .orderBy(asc(projectSecrets.name)),
    ]);

    return { orgSecrets: orgRows, projectSecrets: projectRows };
  }

  private async readInstallation(
    orgId: string,
    installationDbId: string,
    tx: DbExecutor | null,
  ): Promise<GitHubInstallationRow | null> {
    if (this.options.loadInstallation) {
      const row = await this.options.loadInstallation(orgId, installationDbId);
      return row && row.orgId === orgId ? row : null;
    }
    if (!tx) {
      throw new Error("ProjectRegistry requires dbScope or loadInstallation hook to load GitHub installations");
    }

    const [row] = await tx
      .select()
      .from(githubInstallations)
      .where(and(eq(githubInstallations.orgId, orgId), eq(githubInstallations.id, installationDbId)))
      .limit(1);
    return row ?? null;
  }

  private async decryptSecretRows(
    orgId: string,
    scope: SecretScope,
    rows: readonly EncryptedSecretRow[],
    tx: DbExecutor | null,
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (this.options.decryptSecret) {
        out[row.name] = await this.options.decryptSecret(row.ciphertext, { orgId, scope, name: row.name });
        continue;
      }
      if (!tx) {
        throw new Error("ProjectRegistry requires dbScope or decryptSecret hook to decrypt secret rows");
      }
      out[row.name] = await this.vault.decryptSecret(orgId, scope, row.name, row.ciphertext, tx);
    }
    return out;
  }

  private buildRuntime(
    orgId: string,
    project: ProjectRow,
    secrets: Record<string, string>,
    installation: GitHubInstallationRow | null,
    configSignature: string,
    repos: ProjectRepoRecord[],
    installationsById: ReadonlyMap<string, GitHubInstallationRow>,
  ): Omit<ProjectRuntime, "project"> {
    const config = ProjectConfigV3Schema.parse(project.config);
    const sandboxImage = config.runtime.image.trim() || this.options.env.SANDBOX_IMAGE || DEFAULT_RUNTIME_IMAGE;
    const models = {
      developer: config.agent.models.developer || this.options.env.MODEL_DEVELOPER,
      fast: config.agent.models.fast || this.options.env.MODEL_FAST,
    };

    const primaryRepo = repos.find((r) => r.isPrimary) ?? repos[0];
    if (!primaryRepo) {
      throw new Error(`Project ${project.id} has no repositories configured`);
    }

    const resolveVcsToken = async (repoKey?: string): Promise<string> => {
      const target = repoKey === undefined ? primaryRepo : repos.find((r) => r.key === repoKey);
      if (!target) {
        throw new HttpError(404, `Repository "${repoKey}" is not part of project ${project.slug}`);
      }
      const repoInstallation = target.isPrimary
        ? installation
        : target.githubInstallationId
          ? (installationsById.get(target.githubInstallationId) ?? null)
          : null;
      if (repoInstallation && this.options.githubApp && !repoInstallation.suspendedAt) {
        return this.options.githubApp.getInstallationToken(repoInstallation.installationId, target.repo);
      }
      if (secrets.GITHUB_TOKEN) {
        return secrets.GITHUB_TOKEN;
      }
      if (this.options.fakes) {
        return FAKE_VCS_TOKEN;
      }
      return "";
    };

    const deployProvidersByTargetId = new Map<string, DeployProvider>();

    if (this.options.fakes) {
      const vcs = new FakeVcsProvider(primaryRepo.owner, primaryRepo.repo);
      this.options.onFakeVcs?.(project.id, vcs);
      for (const target of config.deployTargets) {
        const url =
          target.config.url ??
          target.config.healthUrl ??
          `https://${project.slug}-${target.id}.stage.example`;
        deployProvidersByTargetId.set(target.id, new FakeDeployProvider(url, target.provider));
      }
      return {
        orgId,
        config,
        configSignature,
        vcs,
        deployProvidersByTargetId,
        secrets,
        installation,
        repos,
        primaryRepo,
        resolveVcsToken,
        vcsIsFake: true,
        models,
        sandboxImage,
      };
    }

    for (const target of config.deployTargets) {
      deployProvidersByTargetId.set(target.id, createLiveDeployProvider(target.provider));
    }

    return {
      orgId,
      config,
      configSignature,
      vcs: this.liveVcs,
      deployProvidersByTargetId,
      secrets,
      installation,
      repos,
      primaryRepo,
      resolveVcsToken,
      vcsIsFake: false,
      models,
      sandboxImage,
    };
  }
}

import { defaultTenantVault, type TenantVault } from "../crypto/vault.js";
import { db, type Db } from "../db/index.js";
import { createDbScope, type DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { bus, type EventBus } from "../events/bus.js";
import type { EfsAccessPointManager } from "../execution/efs-access-points.js";
import { createExecutionContext } from "../execution/factory.js";
import { resolveRunTokenSecret, type RunTokenSecret } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { GitHubAppService } from "../integrations/github-app.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type { ArtifactStore, ExecutionPlane } from "../ports.js";
import { buildServiceSettings, type ServiceSettings } from "../settings.js";

export interface Deps {
  dbScope: DbScope;
  vault: TenantVault;
  githubApp: GitHubAppService;
  efsAccessPointManager?: EfsAccessPointManager;
  executionPlane: ExecutionPlane;
  artifacts: ArtifactStore;
  bus: EventBus;
  registry: ProjectRegistry;
  runTokenSecret: RunTokenSecret;
  workerControlPlaneUrl: string;
  settings: ServiceSettings;
}

export const TIMEOUTS = {
  DEPLOYMENT: 15 * 60_000,
  RECONCILE_GRACE_MS: 15_000,
} as const;

export interface CreateDepsOverrides extends Partial<Deps> {
  /** Drizzle handle used to build the default `dbScope` and execution context (tests pass a sim DB). */
  db?: Db;
}

export function createDeps(overrides: CreateDepsOverrides = {}): Deps {
  const resolvedDb = overrides.db ?? db;
  const dbScope = overrides.dbScope ?? createDbScope(resolvedDb);
  const vault = overrides.vault ?? defaultTenantVault;
  const runTokenSecret =
    overrides.runTokenSecret ?? resolveRunTokenSecret(env.RUN_TOKEN_SECRET, env.SECRETS_ENCRYPTION_KEY);

  const context = createExecutionContext(env, resolvedDb, {
    executionPlane: overrides.executionPlane,
    artifacts: overrides.artifacts,
    workerControlPlaneUrl: overrides.workerControlPlaneUrl,
    dbScope,
    efsAccessPointManager: overrides.efsAccessPointManager,
  });

  const resolvedBus = overrides.bus ?? bus;
  resolvedBus.setDbScope(dbScope);

  const fakePlane = context.executionPlane instanceof FakeExecutionPlane ? context.executionPlane : null;

  let registry!: ProjectRegistry;
  const githubApp =
    overrides.githubApp ??
    new GitHubAppService({
      appId: env.GITHUB_APP_ID,
      appSlug: env.GITHUB_APP_SLUG,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET,
      stateSecret: runTokenSecret,
      dbScope,
      onOrgInvalidated: (orgId) => registry.invalidateOrg(orgId),
    });

  registry =
    overrides.registry ??
    new ProjectRegistry({
      fakes: env.SDLC_FAKES,
      env,
      dbScope,
      vault,
      githubApp,
      onFakeVcs: fakePlane ? (projectId, vcs) => fakePlane.registerVcs(projectId, vcs) : undefined,
    });

  return {
    dbScope,
    vault,
    githubApp,
    efsAccessPointManager: context.efsAccessPointManager,
    executionPlane: context.executionPlane,
    artifacts: context.artifacts,
    bus: resolvedBus,
    registry,
    runTokenSecret,
    workerControlPlaneUrl: context.workerControlPlaneUrl,
    settings: overrides.settings ?? buildServiceSettings(env),
  };
}

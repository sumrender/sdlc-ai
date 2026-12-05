import { defaultTenantVault, type TenantVault } from "../crypto/vault.js";
import { db, type Db } from "../db/index.js";
import { createDbScope, type DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { bus, type EventBus } from "../events/bus.js";
import { EfsAccessPointManager } from "../execution/efs-access-points.js";
import { createExecutionContext } from "../execution/factory.js";
import { resolveRunTokenSecret, type RunTokenSecret } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { GitHubAppService } from "../integrations/github-app.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type { ArtifactStore, ExecutionPlane } from "../ports.js";

export interface Deps {
  db: Db;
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
}

export const TIMEOUTS = {
  DEPLOYMENT: 15 * 60_000,
  RECONCILE_GRACE_MS: 15_000,
} as const;

export function createDeps(overrides: Partial<Deps> = {}): Deps {
  const resolvedDb = overrides.db ?? db;
  const dbScope = overrides.dbScope ?? createDbScope(resolvedDb);
  const vault = overrides.vault ?? defaultTenantVault;
  const runTokenSecret =
    overrides.runTokenSecret ?? resolveRunTokenSecret(env.RUN_TOKEN_SECRET, env.SECRETS_ENCRYPTION_KEY);

  const efsAccessPointManager =
    overrides.efsAccessPointManager ??
    (env.EXECUTION_PLANE === "ecs" && env.ECS_EFS_FILE_SYSTEM_ID && env.AWS_REGION
      ? new EfsAccessPointManager({
          fileSystemId: env.ECS_EFS_FILE_SYSTEM_ID,
          region: env.AWS_REGION,
          dbScope,
        })
      : undefined);

  const context = createExecutionContext(env, resolvedDb, {
    executionPlane: overrides.executionPlane,
    artifacts: overrides.artifacts,
    workerControlPlaneUrl: overrides.workerControlPlaneUrl,
    dbScope,
    efsAccessPointManager,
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
    db: resolvedDb,
    dbScope,
    vault,
    githubApp,
    efsAccessPointManager: efsAccessPointManager ?? context.efsAccessPointManager,
    executionPlane: context.executionPlane,
    artifacts: context.artifacts,
    bus: resolvedBus,
    registry,
    runTokenSecret,
    workerControlPlaneUrl: context.workerControlPlaneUrl,
  };
}

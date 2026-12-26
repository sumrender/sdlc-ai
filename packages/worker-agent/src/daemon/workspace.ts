import {
  stageNeedsRuntimeEnv,
  type Component,
  type RunSpec,
  type SandboxBootstrapSpec,
} from "@sdlc-ai/shared";
import type { LogFn } from "../client.js";
import type { getHeadSha, setupRepo, syncWorkspaceBranch } from "../git.js";
import {
  resolveComponentsWithDeps,
  resolveVerifyComponents,
  type runSetupCommands,
} from "../stages/common.js";
import { resolvePreviewComponents } from "../stages/preview.js";
import type { saveWorkspaceHandoff, tryRestoreWorkspaceHandoff } from "../workspace-handoff.js";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export interface SandboxWorkspaceOptions {
  repoDir: string;
  cacheDir: string;
  bootstrap: SandboxBootstrapSpec;
  log: LogFn;
  setupRepo: typeof setupRepo;
  syncWorkspaceBranch: typeof syncWorkspaceBranch;
  getHeadSha: typeof getHeadSha;
  runSetupCommands: typeof runSetupCommands;
  tryRestoreWorkspaceHandoff: typeof tryRestoreWorkspaceHandoff;
  saveWorkspaceHandoff: typeof saveWorkspaceHandoff;
}

function resolveSetupComponents(spec: RunSpec): Component[] {
  if (spec.runKind === "PREVIEW") return resolvePreviewComponents(spec.config);
  if (spec.stageKind === "VERIFY_COMPONENT" && spec.verifyComponentId) {
    return resolveVerifyComponents(spec.config, spec.verifyComponentId);
  }
  return resolveComponentsWithDeps(spec.config, spec.componentIds);
}

/**
 * The task's main checkout (`repoDir`), kept warm across runs: its head commit,
 * which component setups are already installed, exclusive access for stages that
 * write to it, and the snapshot handed to the task's next sandbox.
 */
export class SandboxWorkspace {
  private currentHeadSha: string | null;
  private readonly installedSetupIds = new Set<string>();
  private savedHandoffSha: string | null = null;
  private handoffDirty = false;
  private mutex: Promise<void> = Promise.resolve();

  constructor(private readonly options: SandboxWorkspaceOptions) {
    this.currentHeadSha = options.bootstrap.repo.headSha ?? null;
  }

  get repoDir(): string {
    return this.options.repoDir;
  }

  get headSha(): string | null {
    return this.currentHeadSha;
  }

  get setupComponentIds(): string[] {
    return [...this.installedSetupIds];
  }

  /** Fills `repoDir` from the previous sandbox's handoff snapshot, or by cloning. */
  async prepare(sandboxToken: string, signal: AbortSignal): Promise<void> {
    if (!(await this.restoreHandoff(signal))) {
      await this.checkout(sandboxToken, signal);
    }
    this.currentHeadSha = (await this.options.getHeadSha(this.repoDir, signal)) ?? this.currentHeadSha;
  }

  private async restoreHandoff(signal: AbortSignal): Promise<boolean> {
    const { bootstrap, cacheDir, repoDir, log } = this.options;
    const { headSha } = bootstrap.repo;
    if (!headSha) return false;
    const handoff = await this.options.tryRestoreWorkspaceHandoff({
      cacheDir,
      repoDir,
      taskId: bootstrap.taskId,
      expectedHeadSha: headSha,
      runtimeImage: bootstrap.config.runtime.image,
      gitProxyUrl: bootstrap.gitProxyUrl,
      log,
      signal,
    });
    if (!handoff.restored) return false;
    this.savedHandoffSha = headSha.toLowerCase();
    for (const id of handoff.setupComponentIds) {
      this.installedSetupIds.add(id);
    }
    return true;
  }

  private async checkout(sandboxToken: string, signal: AbortSignal): Promise<void> {
    const { bootstrap, repoDir, log } = this.options;
    const { repo } = bootstrap;
    const checkoutMode = repo.branchName ? "branch" : "default";
    log(`Setting up repository (${repo.owner}/${repo.repo}, mode=${checkoutMode})`, "system");
    await this.options.setupRepo({
      gitProxyUrl: bootstrap.gitProxyUrl,
      runToken: sandboxToken,
      defaultBranch: repo.defaultBranch,
      branchName: repo.branchName,
      checkoutMode,
      cwd: repoDir,
      signal,
    });
  }

  /** Serializes stages that execute in `repoDir`. */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((r) => {
      release = r;
    });
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Brings `repoDir` to the run's branch and installs any setup it still lacks. Call under `withLock`. */
  async prepareForRun(spec: RunSpec, runToken: string, log: LogFn, signal: AbortSignal): Promise<void> {
    if (spec.repo.branchName) {
      const synced = await this.options.syncWorkspaceBranch({
        gitProxyUrl: spec.gitProxyUrl,
        runToken,
        defaultBranch: spec.repo.defaultBranch,
        branchName: spec.repo.branchName,
        expectedHeadSha: spec.repo.headSha ?? null,
        cwd: this.repoDir,
        signal,
      });
      if (synced) this.currentHeadSha = synced;
    }
    if (stageNeedsRuntimeEnv(spec.stageKind)) {
      await this.ensureSetup(spec, log, signal);
    }
  }

  private async ensureSetup(spec: RunSpec, log: LogFn, signal: AbortSignal): Promise<void> {
    const components = resolveSetupComponents(spec);
    const uncovered = components.filter((c) => !this.installedSetupIds.has(c.id));
    if (uncovered.length > 0) {
      await this.options.runSetupCommands(spec, this.repoDir, uncovered, log, signal, {
        skipGlobalSetup: this.installedSetupIds.size > 0,
      });
      for (const comp of uncovered) {
        this.installedSetupIds.add(comp.id);
      }
    } else if (components.length > 0) {
      log("Setup skipped (warm task sandbox already prepared)", "system");
    }
  }

  /** Records a commit a run produced in `repoDir`, making a new handoff snapshot worthwhile. */
  recordCommit(commitSha: string | null | undefined): void {
    if (!commitSha || !FULL_SHA_RE.test(commitSha)) return;
    this.currentHeadSha = commitSha;
    this.handoffDirty = true;
  }

  /** Snapshots the workspace for the task's next sandbox if it has commits not yet saved. Best-effort. */
  async saveHandoff(): Promise<void> {
    const commitSha = this.currentHeadSha;
    if (!this.handoffDirty || !commitSha || !FULL_SHA_RE.test(commitSha)) return;
    if (this.savedHandoffSha === commitSha.toLowerCase()) return;
    const { bootstrap, cacheDir, repoDir, log } = this.options;
    await this.options
      .saveWorkspaceHandoff({
        cacheDir,
        repoDir,
        taskId: bootstrap.taskId,
        commitSha,
        runtimeImage: bootstrap.config.runtime.image,
        setupComponentIds: this.setupComponentIds,
        log,
      })
      .catch(() => undefined);
    this.savedHandoffSha = commitSha.toLowerCase();
    this.handoffDirty = false;
  }
}

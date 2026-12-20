import os from "node:os";
import path from "node:path";
import type { ensureDetachedWorktree, removeWorktree } from "./git.js";

interface WorktreeLeaseEntry {
  key: string;
  path: string;
  refs: number;
  creating?: Promise<string>;
}

export interface WorktreeLeaseManagerOptions {
  repoDir: string;
  sandboxId: string;
  ensureDetachedWorktree: typeof ensureDetachedWorktree;
  removeWorktree: typeof removeWorktree;
}

export interface AcquireWorktreeInput {
  kind: "PLANNING" | "AGENT_REVIEW";
  targetSha?: string | null;
  branchName?: string | null;
  defaultBranch: string;
  gitProxyUrl: string;
  runToken: string;
  signal: AbortSignal;
}

export interface WorktreeLeaseHandle {
  path: string;
  release: () => Promise<void>;
}

/**
 * Reference-counted manager for detached git worktrees shared by concurrent
 * read-only stages (e.g. parallel `AGENT_REVIEW` reviewers).
 */
export class WorktreeLeaseManager {
  private readonly leases = new Map<string, WorktreeLeaseEntry>();
  private readonly repoDir: string;
  private readonly sandboxId: string;
  private readonly doEnsureWorktree: typeof ensureDetachedWorktree;
  private readonly doRemoveWorktree: typeof removeWorktree;

  constructor(options: WorktreeLeaseManagerOptions) {
    this.repoDir = options.repoDir;
    this.sandboxId = options.sandboxId;
    this.doEnsureWorktree = options.ensureDetachedWorktree;
    this.doRemoveWorktree = options.removeWorktree;
  }

  async acquire(input: AcquireWorktreeInput): Promise<WorktreeLeaseHandle> {
    const keyTag = input.kind === "PLANNING" ? "plan" : "review";
    const refPart = (input.targetSha || input.branchName || input.defaultBranch).replace(/[^A-Za-z0-9_-]/g, "_");
    const leaseKey = `${keyTag}:${refPart}`;
    let lease = this.leases.get(leaseKey);

    if (!lease) {
      const wtPath = path.join(os.tmpdir(), `sdlc-${keyTag}-${this.sandboxId.slice(0, 8)}-${refPart.slice(0, 16)}`);
      lease = { key: leaseKey, path: wtPath, refs: 0 };
      this.leases.set(leaseKey, lease);
      lease.creating = this.doEnsureWorktree({
        repoDir: this.repoDir,
        worktreePath: wtPath,
        targetSha: input.targetSha,
        branchName: input.branchName,
        defaultBranch: input.defaultBranch,
        gitProxyUrl: input.gitProxyUrl,
        runToken: input.runToken,
        signal: input.signal,
      })
        .then(() => wtPath)
        .finally(() => {
          if (lease) lease.creating = undefined;
        });
    }

    lease.refs += 1;
    try {
      if (lease.creating) {
        await lease.creating;
      }
    } catch (err) {
      lease.refs -= 1;
      if (lease.refs <= 0) {
        this.leases.delete(leaseKey);
        await this.doRemoveWorktree(this.repoDir, lease.path).catch(() => undefined);
      }
      throw err;
    }

    let released = false;
    return {
      path: lease.path,
      release: async () => {
        if (released) return;
        released = true;
        const current = this.leases.get(leaseKey);
        if (!current) return;
        current.refs -= 1;
        if (current.refs <= 0) {
          this.leases.delete(leaseKey);
          await this.doRemoveWorktree(this.repoDir, current.path).catch(() => undefined);
        }
      },
    };
  }

  async releaseAll(): Promise<void> {
    for (const wt of [...this.leases.values()]) {
      await this.doRemoveWorktree(this.repoDir, wt.path).catch(() => undefined);
    }
    this.leases.clear();
  }
}

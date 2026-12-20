import fs from "node:fs";
import path from "node:path";
import { buildAgentMarkdown, cleanupSdlcOpenCodeFiles, getTrackedOpencodeAgentFiles } from "./opencode.js";
import type { HarnessRunOptions } from "./types.js";

interface AgentFileLease {
  key: string;
  repoDir: string;
  agentFile: string;
  content: string;
  isTracked: boolean;
  priorTrackedContent: string | null;
  refs: number;
}

export interface AgentFileLeaseManagerOptions {
  /** Called after writing/updating an agent file so the server can evict its location cache. */
  onFileMutated?: (repoDir: string) => Promise<void>;
}

/**
 * Manages ref-counted `.opencode/agent/<name>.md` leases per repository directory
 * so concurrent OpenCode sessions sharing a detached worktree never clobber or
 * prematurely delete each other's agent files.
 */
export class AgentFileLeaseManager {
  private readonly leases = new Map<string, AgentFileLease>();
  private readonly repoMutexes = new Map<string, Promise<void>>();
  private readonly onFileMutated?: (repoDir: string) => Promise<void>;

  constructor(options: AgentFileLeaseManagerOptions = {}) {
    this.onFileMutated = options.onFileMutated;
  }

  private async withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
    const resolved = path.resolve(repoDir);
    const prev = this.repoMutexes.get(resolved) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.repoMutexes.set(resolved, tail);
    try {
      return await next;
    } finally {
      if (this.repoMutexes.get(resolved) === tail) {
        this.repoMutexes.delete(resolved);
      }
    }
  }

  async acquire(
    repoDir: string,
    agentName: string,
    description: string,
    permissionMode: HarnessRunOptions["permissionMode"],
    rolePrompt: string,
  ): Promise<() => Promise<void>> {
    const resolvedRepo = path.resolve(repoDir);
    const agentFile = path.join(resolvedRepo, ".opencode", "agent", `${agentName}.md`);
    const leaseKey = `${resolvedRepo}::${agentName}`;
    const content = buildAgentMarkdown(description, permissionMode, rolePrompt);

    await this.withRepoLock(resolvedRepo, async () => {
      const existing = this.leases.get(leaseKey);
      if (existing) {
        existing.refs += 1;
        if (existing.content !== content) {
          fs.writeFileSync(existing.agentFile, content, "utf8");
          existing.content = content;
          await this.onFileMutated?.(resolvedRepo);
        }
        return;
      }

      const tracked = await getTrackedOpencodeAgentFiles(resolvedRepo);
      const isTracked = tracked.has(path.resolve(agentFile));
      const priorTrackedContent =
        isTracked && fs.existsSync(agentFile) ? fs.readFileSync(agentFile, "utf8") : null;

      fs.mkdirSync(path.dirname(agentFile), { recursive: true });
      fs.writeFileSync(agentFile, content, "utf8");
      this.leases.set(leaseKey, {
        key: leaseKey,
        repoDir: resolvedRepo,
        agentFile,
        content,
        isTracked,
        priorTrackedContent,
        refs: 1,
      });
      await this.onFileMutated?.(resolvedRepo);
    });

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.withRepoLock(resolvedRepo, async () => {
        const lease = this.leases.get(leaseKey);
        if (!lease) return;
        lease.refs -= 1;
        if (lease.refs > 0) return;

        this.leases.delete(leaseKey);
        if (lease.priorTrackedContent !== null) {
          try {
            fs.writeFileSync(lease.agentFile, lease.priorTrackedContent, "utf8");
          } catch {
            // Ignore restore failure.
          }
          return;
        }

        // Only prune `.opencode/agent` and `.opencode` when no other active leases remain in this repoDir.
        const anySiblingInRepo = [...this.leases.values()].some((l) => l.repoDir === resolvedRepo);
        if (anySiblingInRepo) {
          if (!lease.isTracked) {
            try {
              fs.unlinkSync(lease.agentFile);
            } catch {
              // Ignore already deleted file.
            }
          }
        } else {
          await cleanupSdlcOpenCodeFiles(resolvedRepo, [lease.agentFile]);
        }
      });
    };
  }
}

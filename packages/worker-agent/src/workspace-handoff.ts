import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { LogFn } from "./client.js";
import { runCommand } from "./shell.js";

export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
export const STALE_TMP_TTL_MS = 60 * 60 * 1000;
export const MAX_PROJECT_HANDOFFS = 10;
export const META_FILENAME = ".sdlc-handoff.json";

const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/i;

const HandoffMetaSchema = z.object({
  version: z.literal(1),
  taskId: z.string().regex(SAFE_TASK_ID_RE),
  commitSha: z.string().regex(SAFE_SHA_RE),
  runtimeImage: z.string().min(1),
  setupComponentIds: z.array(z.string()),
  createdAt: z.string(),
});
export type HandoffMeta = z.infer<typeof HandoffMetaSchema>;

export function resolveCacheDir(): string {
  const configured = process.env.SDLC_CACHE_DIR?.trim();
  return configured && configured.length > 0 ? configured : "/cache";
}

function assertSafeId(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) {
    throw new Error(`Invalid ${label} "${value}" for workspace handoff`);
  }
  return value;
}

function clearDirContents(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function readMetaFile(snapshotDir: string): HandoffMeta | null {
  try {
    const raw = fs.readFileSync(path.join(snapshotDir, META_FILENAME), "utf8");
    const parsed = HandoffMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface PruneWorkspaceHandoffsOptions {
  keepTaskId?: string;
  keepSha?: string;
  nowMs?: number;
  ttlMs?: number;
  staleTmpTtlMs?: number;
  maxSnapshots?: number;
}

export function pruneWorkspaceHandoffs(
  cacheDir: string,
  options: PruneWorkspaceHandoffsOptions = {},
): number {
  const workspacesDir = path.join(cacheDir, "workspaces");
  if (!fs.existsSync(workspacesDir)) return 0;

  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? HANDOFF_TTL_MS;
  const staleTmpTtlMs = options.staleTmpTtlMs ?? STALE_TMP_TTL_MS;
  const maxSnapshots = options.maxSnapshots ?? MAX_PROJECT_HANDOFFS;
  const keepShaLower = options.keepSha?.toLowerCase();

  let removed = 0;
  const survivors: Array<{ dir: string; timestampMs: number; taskId: string; sha: string }> = [];

  for (const taskEntry of fs.readdirSync(workspacesDir, { withFileTypes: true })) {
    if (!taskEntry.isDirectory()) continue;
    const taskId = taskEntry.name;
    const taskDir = path.join(workspacesDir, taskId);

    for (const entry of fs.readdirSync(taskDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const entryPath = path.join(taskDir, entry.name);

      if (entry.name.startsWith(".tmp-")) {
        try {
          const stat = fs.statSync(entryPath);
          if (nowMs - stat.mtimeMs > staleTmpTtlMs) {
            fs.rmSync(entryPath, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          // Ignore races with other containers.
        }
        continue;
      }

      if (!SAFE_SHA_RE.test(entry.name)) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
        continue;
      }

      const shaLower = entry.name.toLowerCase();
      if (options.keepTaskId === taskId && keepShaLower && shaLower !== keepShaLower) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
        continue;
      }

      const meta = readMetaFile(entryPath);
      let createdMs: number;
      if (meta) {
        createdMs = Date.parse(meta.createdAt);
      } else {
        try {
          createdMs = fs.statSync(entryPath).mtimeMs;
        } catch {
          createdMs = 0;
        }
      }

      if (!Number.isFinite(createdMs) || nowMs - createdMs > ttlMs) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
        continue;
      }

      survivors.push({ dir: entryPath, timestampMs: createdMs, taskId, sha: shaLower });
    }

    try {
      if (fs.readdirSync(taskDir).length === 0) {
        fs.rmdirSync(taskDir);
      }
    } catch {
      // Ignore if non-empty or concurrently modified.
    }
  }

  if (survivors.length > maxSnapshots) {
    survivors.sort((a, b) => a.timestampMs - b.timestampMs);
    let excess = survivors.length - maxSnapshots;
    for (const cand of survivors) {
      if (excess <= 0) break;
      if (options.keepTaskId === cand.taskId && keepShaLower === cand.sha) continue;
      try {
        fs.rmSync(cand.dir, { recursive: true, force: true });
        removed += 1;
        excess -= 1;
        const parent = path.dirname(cand.dir);
        if (fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      } catch {
        // Ignore concurrent cleanup.
      }
    }
  }

  return removed;
}

export interface SaveWorkspaceHandoffInput {
  cacheDir?: string;
  repoDir: string;
  taskId: string;
  commitSha: string;
  runtimeImage: string;
  setupComponentIds: readonly string[];
  log: LogFn;
  signal?: AbortSignal;
}

export async function saveWorkspaceHandoff(input: SaveWorkspaceHandoffInput): Promise<boolean> {
  const cacheDir = input.cacheDir ?? resolveCacheDir();
  if (!fs.existsSync(cacheDir)) {
    return false;
  }

  let tmpDir: string | null = null;
  try {
    const taskId = assertSafeId(input.taskId, SAFE_TASK_ID_RE, "taskId");
    const commitSha = assertSafeId(input.commitSha.toLowerCase(), SAFE_SHA_RE, "commitSha");

    const taskDir = path.join(cacheDir, "workspaces", taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.accessSync(taskDir, fs.constants.W_OK);

    const targetDir = path.join(taskDir, commitSha);
    if (fs.existsSync(targetDir)) {
      pruneWorkspaceHandoffs(cacheDir, { keepTaskId: taskId, keepSha: commitSha });
      return true;
    }

    tmpDir = path.join(taskDir, `.tmp-${randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    const cpRes = await runCommand("cp", ["-a", `${input.repoDir}/.`, tmpDir], {
      timeoutMs: 3 * 60_000,
      signal: input.signal,
    });
    if (cpRes.exitCode !== 0 || cpRes.timedOut || cpRes.cancelled) {
      throw new Error(`cp -a failed (exit ${cpRes.exitCode}): ${cpRes.stderr.trim()}`);
    }

    const meta: HandoffMeta = {
      version: 1,
      taskId,
      commitSha,
      runtimeImage: input.runtimeImage,
      setupComponentIds: [...input.setupComponentIds],
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(tmpDir, META_FILENAME), JSON.stringify(meta), "utf8");

    if (fs.existsSync(targetDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      fs.renameSync(tmpDir, targetDir);
    }
    tmpDir = null;

    pruneWorkspaceHandoffs(cacheDir, { keepTaskId: taskId, keepSha: commitSha });
    input.log(
      `Saved workspace handoff snapshot (${commitSha.slice(0, 7)}, setup=[${input.setupComponentIds.join(",")}])`,
      "system",
    );
    return true;
  } catch (err) {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    input.log(
      `[warn] Failed to save workspace handoff snapshot: ${err instanceof Error ? err.message : String(err)}`,
      "system",
    );
    return false;
  }
}

export interface RestoreWorkspaceHandoffInput {
  cacheDir?: string;
  repoDir: string;
  taskId: string;
  expectedHeadSha: string;
  runtimeImage: string;
  gitProxyUrl: string;
  log: LogFn;
  signal?: AbortSignal;
  ttlMs?: number;
}

export interface RestoreWorkspaceHandoffResult {
  restored: boolean;
  setupComponentIds: string[];
}

export async function tryRestoreWorkspaceHandoff(
  input: RestoreWorkspaceHandoffInput,
): Promise<RestoreWorkspaceHandoffResult> {
  const cacheDir = input.cacheDir ?? resolveCacheDir();
  if (!fs.existsSync(cacheDir)) {
    return { restored: false, setupComponentIds: [] };
  }

  let taskId: string;
  let expectedSha: string;
  try {
    taskId = assertSafeId(input.taskId, SAFE_TASK_ID_RE, "taskId");
    expectedSha = assertSafeId(input.expectedHeadSha.toLowerCase(), SAFE_SHA_RE, "expectedHeadSha");
  } catch {
    return { restored: false, setupComponentIds: [] };
  }

  const snapshotDir = path.join(cacheDir, "workspaces", taskId, expectedSha);
  if (!fs.existsSync(snapshotDir)) {
    return { restored: false, setupComponentIds: [] };
  }

  const meta = readMetaFile(snapshotDir);
  if (!meta) {
    input.log("Workspace handoff ignored: missing or invalid metadata; cloning cleanly", "system");
    return { restored: false, setupComponentIds: [] };
  }
  if (meta.taskId !== taskId || meta.commitSha.toLowerCase() !== expectedSha) {
    input.log("Workspace handoff ignored: task/commit metadata mismatch; cloning cleanly", "system");
    return { restored: false, setupComponentIds: [] };
  }
  if (meta.runtimeImage !== input.runtimeImage) {
    input.log(
      `Workspace handoff ignored: runtime image changed (${meta.runtimeImage} -> ${input.runtimeImage}); cloning cleanly`,
      "system",
    );
    return { restored: false, setupComponentIds: [] };
  }

  const createdMs = Date.parse(meta.createdAt);
  const ttlMs = input.ttlMs ?? HANDOFF_TTL_MS;
  if (!Number.isFinite(createdMs) || Date.now() - createdMs > ttlMs) {
    input.log("Workspace handoff ignored: snapshot expired; cloning cleanly", "system");
    fs.rmSync(snapshotDir, { recursive: true, force: true });
    return { restored: false, setupComponentIds: [] };
  }

  try {
    fs.mkdirSync(input.repoDir, { recursive: true });
    clearDirContents(input.repoDir);

    const cpRes = await runCommand("cp", ["-a", `${snapshotDir}/.`, input.repoDir], {
      timeoutMs: 3 * 60_000,
      signal: input.signal,
    });
    if (cpRes.exitCode !== 0 || cpRes.timedOut || cpRes.cancelled) {
      throw new Error(`cp -a failed (exit ${cpRes.exitCode}): ${cpRes.stderr.trim()}`);
    }

    fs.rmSync(path.join(input.repoDir, META_FILENAME), { force: true });

    const headRes = await runCommand("git", ["rev-parse", "HEAD"], {
      cwd: input.repoDir,
      timeoutMs: 30_000,
      signal: input.signal,
    });
    const actualSha = headRes.stdout.trim().toLowerCase();
    if (headRes.exitCode !== 0 || actualSha !== expectedSha) {
      throw new Error(`HEAD mismatch after restore (expected ${expectedSha}, got ${actualSha || "none"})`);
    }

    await runCommand("git", ["remote", "set-url", "origin", input.gitProxyUrl], {
      cwd: input.repoDir,
      timeoutMs: 30_000,
      signal: input.signal,
    });
    await runCommand("git", ["config", "--unset-all", "http.extraheader"], {
      cwd: input.repoDir,
      timeoutMs: 30_000,
      signal: input.signal,
    }).catch(() => undefined);

    input.log(
      `Restored workspace handoff (${expectedSha.slice(0, 7)}, setup=[${meta.setupComponentIds.join(",")}])`,
      "system",
    );
    return { restored: true, setupComponentIds: [...meta.setupComponentIds] };
  } catch (err) {
    clearDirContents(input.repoDir);
    input.log(
      `Workspace handoff restore failed (${err instanceof Error ? err.message : String(err)}); falling back to clean clone`,
      "system",
    );
    return { restored: false, setupComponentIds: [] };
  }
}

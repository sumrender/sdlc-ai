import fs from "node:fs";
import path from "node:path";
import { resolveEnvTemplate, type EnvFileSpec } from "@sdlc-ai/shared";
import { runCommand } from "./shell.js";

function isWithinDir(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Rejects `target` when following symlinks in its existing ancestors (or the
 * target itself, including a dangling link) would land outside `root`.
 */
function assertNoSymlinkEscape(root: string, target: string, relativePath: string): void {
  const realRoot = realpathOrNull(root);
  if (realRoot === null) return;

  const escapeError = (): Error => new Error(`Path "${relativePath}" escapes repository root via symlink`);
  const tail: string[] = [];
  let probe = target;
  for (;;) {
    const realProbe = realpathOrNull(probe);
    if (realProbe !== null) {
      if (!isWithinDir(realRoot, path.join(realProbe, ...tail))) throw escapeError();
      return;
    }
    if (isSymlink(probe)) {
      // Dangling symlink: writing through it would create its target.
      const parentReal = realpathOrNull(path.dirname(probe)) ?? path.dirname(probe);
      const linkTarget = path.resolve(parentReal, fs.readlinkSync(probe), ...tail);
      if (!isWithinDir(realRoot, linkTarget)) throw escapeError();
      return;
    }
    const parent = path.dirname(probe);
    if (parent === probe) return;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
}

export function resolveSafeRepoPath(repoDir: string, relativePath: string): string {
  const trimmed = relativePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`Invalid relative repo path "${relativePath}"`);
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error(`Path "${relativePath}" must be relative to the repository root`);
  }
  const root = path.resolve(repoDir);
  const target = path.resolve(root, trimmed);
  if (!isWithinDir(root, target)) {
    throw new Error(`Path "${relativePath}" escapes repository root`);
  }

  assertNoSymlinkEscape(root, target, relativePath);
  return target;
}

function unlinkAllSync(paths: readonly string[]): void {
  for (const filePath of paths) {
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // Ignore cleanup errors on already-removed paths, surface nothing in signal handler.
      }
    }
  }
}

/**
 * Materializes ephemeral `envFiles` (after verifying none are tracked by git)
 * for the duration of `fn`, and guarantees deletion in `finally` and on SIGTERM/SIGINT.
 */
export async function withEnvFiles<T>(
  repoDir: string,
  envFiles: readonly EnvFileSpec[],
  resolvedSecrets: Record<string, string>,
  fn: (createdPaths: readonly string[]) => Promise<T>,
): Promise<T> {
  if (envFiles.length === 0) {
    return fn([]);
  }

  const root = path.resolve(repoDir);
  const materialized: Array<{ absPath: string; relPath: string; content: string }> = [];
  const seen = new Set<string>();

  for (const spec of envFiles) {
    const absPath = resolveSafeRepoPath(root, spec.path);
    const relPath = path.relative(root, absPath).split(path.sep).join("/");
    if (!relPath || relPath === ".") {
      throw new Error(`envFile path "${spec.path}" must point to a file`);
    }
    if (seen.has(absPath)) {
      throw new Error(`Duplicate envFile path "${spec.path}"`);
    }
    seen.add(absPath);

    const tracked = await runCommand("git", ["ls-files", "--error-unmatch", "--", relPath], { cwd: root });
    if (tracked.exitCode === 0) {
      throw new Error(`Refusing to overwrite git-tracked file "${relPath}" with an ephemeral envFile`);
    }

    const content = resolveEnvTemplate(spec.content, resolvedSecrets);
    materialized.push({ absPath, relPath, content });
  }

  const createdAbsPaths: string[] = [];
  const cleanupSync = (): void => {
    unlinkAllSync(createdAbsPaths);
  };

  process.once("SIGTERM", cleanupSync);
  process.once("SIGINT", cleanupSync);

  try {
    for (const item of materialized) {
      fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
      fs.writeFileSync(item.absPath, item.content, { encoding: "utf8", mode: 0o600 });
      createdAbsPaths.push(item.absPath);
    }
    return await fn(materialized.map((m) => m.relPath));
  } finally {
    process.removeListener("SIGTERM", cleanupSync);
    process.removeListener("SIGINT", cleanupSync);
    cleanupSync();
  }
}

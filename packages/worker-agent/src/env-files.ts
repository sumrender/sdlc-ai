import fs from "node:fs";
import path from "node:path";
import { resolveEnvTemplate, type EnvFileSpec } from "@sdlc-ai/shared";
import { runCommand } from "./shell.js";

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
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) {
    throw new Error(`Path "${relativePath}" escapes repository root`);
  }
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

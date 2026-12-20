import type { Component, ProjectConfigV3, ReviewerConfig } from "./config";

const MAX_GLOB_CACHE_ENTRIES = 500;
const globCache = new Map<string, RegExp>();

const MAX_BRACE_EXPANSIONS = 128;

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.?\/)+/, "")
    .replace(/\/+/g, "/");
}

function findMatchingBrace(pattern: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function expandBraces(pattern: string): string[] {
  let start = -1;
  let end = -1;
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === "{") {
      const candidateEnd = findMatchingBrace(pattern, i);
      if (candidateEnd !== -1) {
        const inner = pattern.slice(i + 1, candidateEnd);
        if (splitTopLevelCommas(inner).length > 1) {
          start = i;
          end = candidateEnd;
          break;
        }
      }
    }
  }

  if (start === -1 || end === -1) return [pattern];

  const prefix = pattern.slice(0, start);
  const suffix = pattern.slice(end + 1);
  const options = splitTopLevelCommas(pattern.slice(start + 1, end));
  const out: string[] = [];

  for (const option of options) {
    for (const expanded of expandBraces(`${prefix}${option}${suffix}`)) {
      out.push(expanded);
      if (out.length >= MAX_BRACE_EXPANSIONS) return out;
    }
  }
  return out;
}

function compileGlob(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;

  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === undefined) break;
    if (pattern.startsWith("**/", i)) {
      regex += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      regex += "(?:/.*)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      regex += ".*";
      i += 2;
    } else if (ch === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += escapeRegexChar(ch);
      i += 1;
    }
  }
  regex += "$";

  const compiled = new RegExp(regex);
  if (globCache.size >= MAX_GLOB_CACHE_ENTRIES) {
    const oldestKey = globCache.keys().next().value;
    if (oldestKey !== undefined) {
      globCache.delete(oldestKey);
    }
  }
  globCache.set(pattern, compiled);
  return compiled;
}

function matchSingleGlob(file: string, rawPattern: string): boolean {
  const rawTrimmed = rawPattern.trim().replace(/\\/g, "/");
  if (rawTrimmed === "." || rawTrimmed === "./") {
    return true;
  }

  let pattern = normalizePath(rawPattern);
  if (!pattern) return false;

  if (!pattern.includes("*") && !pattern.includes("?")) {
    const dirOrExact = pattern.replace(/\/+$/, "");
    return file === dirOrExact || file.startsWith(`${dirOrExact}/`);
  }

  if (pattern.endsWith("/")) {
    pattern = `${pattern}**`;
  }

  return compileGlob(pattern).test(file);
}

/**
 * Zero-dependency POSIX glob matcher supporting `**`, `*`, `?`, brace
 * alternatives (`{ts,tsx}`), and directory prefixes (e.g. `apps/web` or `apps/web/`).
 */
export function matchGlob(filePath: string, rawPattern: string): boolean {
  const file = normalizePath(filePath).replace(/\/+$/, "");
  if (!file || file === ".") return false;

  const patterns = expandBraces(rawPattern);
  return patterns.some((p) => matchSingleGlob(file, p));
}

/**
 * Topologically sorts components using Kahn's algorithm so every dependency
 * appears before the components that depend on it. Throws on cycles or unknown deps.
 */
export function topologicalSortComponents<T extends Pick<Component, "id" | "dependsOn">>(
  components: readonly T[],
): T[] {
  const byId = new Map<string, T>();
  for (const c of components) {
    if (byId.has(c.id)) {
      throw new Error(`Duplicate component id "${c.id}"`);
    }
    byId.set(c.id, c);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const c of components) {
    inDegree.set(c.id, 0);
    dependents.set(c.id, []);
  }

  for (const c of components) {
    const uniqueDeps = new Set(c.dependsOn);
    for (const dep of uniqueDeps) {
      if (dep === c.id) {
        throw new Error(`Component "${c.id}" cannot depend on itself`);
      }
      if (!byId.has(dep)) {
        throw new Error(`Component "${c.id}" depends on unknown component "${dep}"`);
      }
      inDegree.set(c.id, (inDegree.get(c.id) ?? 0) + 1);
      dependents.get(dep)?.push(c.id);
    }
  }

  const queue: string[] = [];
  for (const c of components) {
    if ((inDegree.get(c.id) ?? 0) === 0) {
      queue.push(c.id);
    }
  }

  const result: T[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) continue;
    const comp = byId.get(id);
    if (comp) result.push(comp);
    for (const depId of dependents.get(id) ?? []) {
      const next = (inDegree.get(depId) ?? 0) - 1;
      inDegree.set(depId, next);
      if (next === 0) {
        queue.push(depId);
      }
    }
  }

  if (result.length !== components.length) {
    const remaining = components.filter((c) => !result.some((r) => r.id === c.id)).map((c) => c.id);
    throw new Error(`Component dependency cycle detected involving: ${remaining.join(", ")}`);
  }

  return result;
}

export const DEFAULT_TEST_PATH_PATTERNS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*Tests.cs",
  "**/*Test.cs",
  "**/test_*.py",
  "**/*_test.py",
  "**/*_test.go",
  "**/__tests__/**",
  "**/e2e/**",
  "**/Tests/**",
  "**/tests/**",
];

export function isTestFileForComponent(
  filePath: string,
  comp: Pick<Component, "testPaths">,
): boolean {
  const patterns = comp.testPaths !== undefined ? comp.testPaths : DEFAULT_TEST_PATH_PATTERNS;
  return patterns.some((pattern) => matchGlob(filePath, pattern));
}

/**
 * Computes the components affected by a list of changed repository paths:
 * - `changedFiles === null` returns all components in topological order.
 * - `changedFiles.length === 0` returns `[]`.
 * - Paths matching `config.scope.ignorePaths` are filtered out first.
 * - If any remaining path matches `config.scope.globalPaths`, returns all components.
 * - Otherwise matches `component.paths`. Test-only edits (matching `component.testPaths`
 *   or `DEFAULT_TEST_PATH_PATTERNS`) mark their own component affected without fanning out
 *   to reverse dependents (`dependsOn`), while non-test edits propagate transitively.
 */
export function affectedComponents(
  config: ProjectConfigV3,
  changedFiles: readonly string[] | null,
): Component[] {
  const ordered = topologicalSortComponents(config.components);
  if (changedFiles === null) return ordered;
  if (changedFiles.length === 0) return [];

  const remaining = changedFiles.filter(
    (file) => !config.scope.ignorePaths.some((pattern) => matchGlob(file, pattern)),
  );
  if (remaining.length === 0) return [];

  if (remaining.some((file) => config.scope.globalPaths.some((pattern) => matchGlob(file, pattern)))) {
    return ordered;
  }

  const directIds = new Set<string>();
  const propagatingIds = new Set<string>();
  for (const file of remaining) {
    for (const comp of ordered) {
      if (comp.paths.some((pattern) => matchGlob(file, pattern))) {
        directIds.add(comp.id);
        if (!isTestFileForComponent(file, comp)) {
          propagatingIds.add(comp.id);
        }
      }
    }
  }

  if (directIds.size === 0) return [];

  const reverseDeps = new Map<string, string[]>();
  for (const comp of ordered) {
    for (const dep of comp.dependsOn) {
      const list = reverseDeps.get(dep);
      if (list) list.push(comp.id);
      else reverseDeps.set(dep, [comp.id]);
    }
  }

  const affected = new Set<string>(directIds);
  const queue = [...propagatingIds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    for (const dependentId of reverseDeps.get(current) ?? []) {
      if (!affected.has(dependentId)) {
        affected.add(dependentId);
        queue.push(dependentId);
      }
    }
  }

  return ordered.filter((comp) => affected.has(comp.id));
}

/**
 * Selects reviewers applicable to the affected components, optionally restricted
 * to `allowedReviewerIds` (e.g. a stage's `reviewerIds`).
 */
export function applicableReviewers(
  config: ProjectConfigV3,
  affectedComponentIds: readonly string[],
  allowedReviewerIds?: readonly string[],
): ReviewerConfig[] {
  const affectedSet = new Set(affectedComponentIds);
  const allowedSet = allowedReviewerIds ? new Set(allowedReviewerIds) : null;

  return config.reviewers.filter((reviewer) => {
    if (allowedSet && !allowedSet.has(reviewer.id)) return false;
    if (reviewer.appliesTo === "all") return true;
    return reviewer.appliesTo.some((compId) => affectedSet.has(compId));
  });
}

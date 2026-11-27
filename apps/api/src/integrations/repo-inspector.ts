import path from "node:path";
import {
  DEFAULT_RUNTIME_IMAGE,
  ProjectConfigV3Schema,
  redactSecrets,
  slugifyProject,
  type Component,
  type DeployTargetConfig,
  type ProjectConfigV3,
  type ReviewerConfig,
  type Sidecar,
  type StageConfig,
} from "@sdlc-ai/shared";
import { z } from "zod";
import { HttpError } from "../errors.js";

export interface InspectOctokitClient {
  rest: {
    repos: {
      get(params: { owner: string; repo: string }): Promise<{ data: { default_branch: string } }>;
      getContent(params: {
        owner: string;
        repo: string;
        path: string;
        ref?: string;
      }): Promise<{ data: unknown }>;
    };
    git: {
      getTree(params: {
        owner: string;
        repo: string;
        tree_sha: string;
        recursive?: string;
      }): Promise<{
        data: {
          truncated?: boolean;
          tree: Array<{ path?: string; type?: string }>;
        };
      }>;
    };
  };
}

export interface RepoInspectionResult {
  detectedPresetId: string | null;
  suggestedConfig: ProjectConfigV3;
  filesSampled: string[];
  notes: string[];
  warnings: string[];
}

const PackageJsonSchema = z.object({
  name: z.string().optional(),
  scripts: z.record(z.string()).optional(),
  dependencies: z.record(z.string()).optional(),
  devDependencies: z.record(z.string()).optional(),
  workspaces: z.union([z.array(z.string()), z.object({ packages: z.array(z.string()).optional() })]).optional(),
});
type ParsedPackageJson = z.infer<typeof PackageJsonSchema>;

const ContentFileSchema = z.object({
  type: z.literal("file"),
  content: z.string().optional(),
  encoding: z.string().optional(),
});

function parsePackageJson(raw: string | null): ParsedPackageJson | null {
  if (!raw) return null;
  try {
    const json: unknown = JSON.parse(raw);
    const parsed = PackageJsonSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseComposeSidecars(composeText: string | null): Sidecar[] {
  if (!composeText) return [];
  const sidecars: Sidecar[] = [];
  const lines = composeText.split(/\r?\n/);

  const pgImageMatch = composeText.match(/image:\s*["']?(postgres(?::[^\s"']+)?)["']?/i);
  if (pgImageMatch?.[1]) {
    const userMatch = composeText.match(/POSTGRES_USER:\s*["']?([^\s"']+)["']?/);
    const passMatch = composeText.match(/POSTGRES_PASSWORD:\s*["']?([^\s"']+)["']?/);
    const dbMatch = composeText.match(/POSTGRES_DB:\s*["']?([^\s"']+)["']?/);
    const user = userMatch?.[1] ?? "app";
    sidecars.push({
      name: "postgres",
      image: pgImageMatch[1],
      ports: [5432],
      env: {
        POSTGRES_USER: user,
        POSTGRES_PASSWORD: passMatch?.[1] ?? "app",
        POSTGRES_DB: dbMatch?.[1] ?? "app",
      },
      readyCmd: `pg_isready -h 127.0.0.1 -p 5432 -U ${user}`,
      readyTimeoutSec: 60,
    });
  }

  const esLine = lines.find((l) => /image:\s*["']?.*elasticsearch/i.test(l));
  if (esLine) {
    const esMatch = esLine.match(/image:\s*["']?([^\s"']+)["']?/i);
    if (esMatch?.[1]) {
      sidecars.push({
        name: "elasticsearch",
        image: esMatch[1],
        ports: [9200],
        env: { "discovery.type": "single-node", "xpack.security.enabled": "false" },
        readyCmd: "curl -sf http://127.0.0.1:9200/_cluster/health >/dev/null",
        readyTimeoutSec: 90,
      });
    }
  }

  return sidecars;
}

function detectPackageManager(treePaths: ReadonlySet<string>): "pnpm" | "yarn" | "npm" {
  if (treePaths.has("pnpm-lock.yaml") || treePaths.has("pnpm-workspace.yaml")) return "pnpm";
  if (treePaths.has("yarn.lock")) return "yarn";
  return "npm";
}

function detectDotnetMajor(csprojText: string | null): string {
  if (!csprojText) return "8";
  const match = csprojText.match(/<TargetFrameworks?>\s*net(\d+)(?:\.\d+)?[^<]*<\/TargetFrameworks?>/i);
  return match?.[1] ?? "8";
}

function runScriptCmd(pm: "pnpm" | "yarn" | "npm", script: string, filterPkg?: string): string {
  if (pm === "pnpm") {
    return filterPkg ? `pnpm --filter ${filterPkg} ${script}` : `pnpm ${script}`;
  }
  if (pm === "yarn") {
    return filterPkg ? `yarn workspace ${filterPkg} ${script}` : `yarn ${script}`;
  }
  return filterPkg ? `npm --workspace ${filterPkg} run ${script}` : `npm run ${script}`;
}

function installCmd(pm: "pnpm" | "yarn" | "npm"): string {
  if (pm === "pnpm") return "pnpm install";
  if (pm === "yarn") return "yarn install --frozen-lockfile";
  return "npm ci";
}

function hasAnyDep(pkg: ParsedPackageJson | null, names: readonly string[]): boolean {
  if (!pkg) return false;
  return names.some((n) => Boolean(pkg.dependencies?.[n] || pkg.devDependencies?.[n]));
}

function stripJsonComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function extractWranglerName(text: string | null): string | null {
  if (!text) return null;
  const cleaned = stripJsonComments(text);
  const jsonMatch = cleaned.match(/"name"\s*:\s*"([^"]+)"/);
  if (jsonMatch?.[1]) return jsonMatch[1];
  const tomlMatch = text.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
  return tomlMatch?.[1] ?? null;
}

function uniqueSlug(base: string, used: Set<string>): string {
  let candidate = slugifyProject(base);
  if (candidate === "new") candidate = "app";
  let idx = 2;
  let current = candidate;
  while (used.has(current)) {
    current = `${candidate.slice(0, 58)}-${idx}`;
    idx += 1;
  }
  used.add(current);
  return current;
}

function buildVerifyConfig(
  pm: "pnpm" | "yarn" | "npm",
  dir: string,
  pkg: ParsedPackageJson | null,
  filterPkg?: string,
  isAngular?: boolean,
): Component["verify"] {
  const cwd = dir === "." ? undefined : dir;
  const e2eScript = pkg?.scripts?.["test:e2e"] ? "test:e2e" : pkg?.scripts?.e2e ? "e2e" : null;
  const testCommand = e2eScript
    ? runScriptCmd(pm, e2eScript, filterPkg)
    : "npx playwright test";

  const previewCommand = pkg?.scripts?.preview
    ? runScriptCmd(pm, "preview -- --host 127.0.0.1 --port 4173", filterPkg)
    : isAngular
      ? "npx ng serve --host 127.0.0.1 --port 4200"
      : runScriptCmd(pm, "dev", filterPkg);
  const port = isAngular && !pkg?.scripts?.preview ? 4200 : 4173;
  const artifactsDir = dir === "." ? "test-results" : `${dir}/test-results`;

  return {
    runner: "playwright",
    prepare: [],
    processes: [
      {
        name: dir === "." ? "web" : slugifyProject(dir),
        command: previewCommand,
        cwd: filterPkg ? undefined : cwd,
        readyUrl: `http://127.0.0.1:${port}`,
        readyTimeoutSec: 60,
      },
    ],
    tests: [
      {
        name: "playwright",
        command: testCommand,
        cwd: filterPkg ? undefined : cwd,
      },
    ],
    artifactsDir,
  };
}

function componentScripts(
  pm: "pnpm" | "yarn" | "npm",
  dir: string,
  pkg: ParsedPackageJson | null,
  filterPkg?: string,
): {
  checks: Component["checks"];
  unitTests: Component["unitTests"];
} {
  const cwd = !filterPkg && dir !== "." ? dir : undefined;
  const checks: Component["checks"] = [];
  const unitTests: Component["unitTests"] = [];

  if (pkg?.scripts?.typecheck) {
    checks.push({ name: "typecheck", command: runScriptCmd(pm, "typecheck", filterPkg), cwd });
  } else if (pkg?.scripts?.lint) {
    checks.push({ name: "lint", command: runScriptCmd(pm, "lint", filterPkg), cwd });
  }
  if (pkg?.scripts?.build) {
    checks.push({ name: "build", command: runScriptCmd(pm, "build", filterPkg), cwd });
  }
  if (pkg?.scripts?.test) {
    unitTests.push({ name: "test", command: runScriptCmd(pm, "test", filterPkg), cwd });
  }
  return { checks, unitTests };
}

function getErrorStatus(err: unknown): number | null {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
}

function safeGitHubErrorMessage(err: unknown, tokenToRedact?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw, tokenToRedact ? [tokenToRedact] : []);
}

/**
 * Fast read-only static GitHub repository inspector. Inspects repo tree and key
 * config files via GitHub API and returns a validated `ProjectConfigV3` plus warnings.
 */
export async function inspectGitHubRepo(
  octokit: InspectOctokitClient,
  owner: string,
  repo: string,
  defaultBranch?: string,
  options?: { tokenToRedact?: string },
): Promise<RepoInspectionResult> {
  const warnings: string[] = [];
  const filesSampled: string[] = [];
  const tokenToRedact = options?.tokenToRedact;

  let resolvedBranch = defaultBranch?.trim() || "";
  if (!resolvedBranch) {
    try {
      const repoInfo = await octokit.rest.repos.get({ owner, repo });
      resolvedBranch = repoInfo.data.default_branch || "main";
    } catch (err) {
      const status = getErrorStatus(err);
      const safeMsg = safeGitHubErrorMessage(err, tokenToRedact);
      if (status === 401 || status === 403) {
        throw new HttpError(
          422,
          `GitHub denied access to ${owner}/${repo} (${status}): ${safeMsg}. Provide a valid GITHUB_TOKEN with repo access.`,
        );
      }
      if (status === 404) {
        throw new HttpError(
          404,
          `Repository ${owner}/${repo} was not found or is private. Provide a GITHUB_TOKEN to inspect private repositories.`,
        );
      }
      throw new HttpError(502, `Failed to inspect ${owner}/${repo}: ${safeMsg}`);
    }
  }

  let treeData: { truncated?: boolean; tree: Array<{ path?: string; type?: string }> } = {
    truncated: false,
    tree: [],
  };
  try {
    const treeRes = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: resolvedBranch,
      recursive: "1",
    });
    treeData = treeRes.data;
  } catch (err) {
    const status = getErrorStatus(err);
    const safeMsg = safeGitHubErrorMessage(err, tokenToRedact);
    const isEmptyRepo = status === 409 || /empty/i.test(safeMsg);
    if (isEmptyRepo) {
      warnings.push(
        `Repository ${owner}/${repo} appears empty (no commits yet on "${resolvedBranch}"); generated a minimal fallback configuration.`,
      );
    } else if (status === 401 || status === 403) {
      throw new HttpError(
        422,
        `GitHub denied access to ${owner}/${repo} (${status}): ${safeMsg}. Provide a valid GITHUB_TOKEN with repo access.`,
      );
    } else if (status === 404) {
      if (!defaultBranch?.trim()) {
        // repos.get succeeded, so branch/tree is missing or repo is empty
        warnings.push(
          `Branch "${resolvedBranch}" has no git tree yet in ${owner}/${repo}; generated a minimal fallback configuration.`,
        );
      } else {
        throw new HttpError(
          404,
          `Repository ${owner}/${repo} (branch "${resolvedBranch}") was not found or is private. Provide a GITHUB_TOKEN to inspect private repositories.`,
        );
      }
    } else {
      throw new HttpError(502, `Failed to read tree for ${owner}/${repo}: ${safeMsg}`);
    }
  }

  if (treeData.truncated) {
    warnings.push("Repository file tree was truncated by GitHub; deep packages may need manual review.");
  }

  const blobPaths = treeData.tree
    .filter((entry) => entry.type === "blob" && typeof entry.path === "string")
    .map((entry) => entry.path as string);
  const treeSet = new Set(blobPaths);

  const candidateFiles = new Set<string>();
  const maybeAdd = (p: string) => {
    if (treeSet.has(p)) candidateFiles.add(p);
  };

  for (const name of [
    "package.json",
    "pnpm-workspace.yaml",
    "docker-compose.yml",
    "compose.yml",
    "docker-compose.yaml",
    "compose.yaml",
    "AGENTS.md",
    "CLAUDE.md",
  ]) {
    maybeAdd(name);
  }

  const csprojFiles = blobPaths.filter((p) => p.endsWith(".csproj") && !p.includes(".Tests")).slice(0, 2);
  for (const cs of csprojFiles) candidateFiles.add(cs);

  const wranglerFiles = blobPaths
    .filter((p) => /(^|\/)wrangler(\.[^/]+)?\.(jsonc?|toml)$/i.test(p))
    .slice(0, 4);
  for (const wf of wranglerFiles) candidateFiles.add(wf);

  const subPackageJsons = blobPaths
    .filter((p) => /^([^/]+|apps\/[^/]+|packages\/[^/]+)\/package\.json$/.test(p))
    .slice(0, 6);
  for (const pj of subPackageJsons) candidateFiles.add(pj);

  const playwrightConfigs = blobPaths
    .filter((p) => /(^|\/)playwright\.config\.[cm]?[jt]s$/i.test(p))
    .slice(0, 3);
  for (const pw of playwrightConfigs) candidateFiles.add(pw);

  const fileContents = new Map<string, string>();
  await Promise.all(
    [...candidateFiles].slice(0, 16).map(async (filePath) => {
      try {
        const res = await octokit.rest.repos.getContent({
          owner,
          repo,
          path: filePath,
          ref: resolvedBranch,
        });
        const parsed = ContentFileSchema.safeParse(res.data);
        if (!parsed.success || parsed.data.content === undefined) return;
        const text =
          parsed.data.encoding === "base64"
            ? Buffer.from(parsed.data.content, "base64").toString("utf8")
            : parsed.data.content;
        filesSampled.push(filePath);
        fileContents.set(filePath, text);
      } catch {
        // Missing or unreadable optional file; continue gracefully.
      }
    }),
  );
  filesSampled.sort();

  const pm = detectPackageManager(treeSet);
  const rootPkg = parsePackageJson(fileContents.get("package.json") ?? null);
  const composeText =
    fileContents.get("docker-compose.yml") ??
    fileContents.get("compose.yml") ??
    fileContents.get("docker-compose.yaml") ??
    fileContents.get("compose.yaml") ??
    null;
  const sidecars = parseComposeSidecars(composeText);

  const contextFiles: string[] = [];
  if (treeSet.has("AGENTS.md")) contextFiles.push("AGENTS.md");
  if (treeSet.has("CLAUDE.md")) contextFiles.push("CLAUDE.md");

  const hasPlaywrightAt = (dir: string) =>
    playwrightConfigs.some((p) => (dir === "." ? !p.includes("/") : p.startsWith(`${dir}/`)));

  const components: Component[] = [];
  const deployTargets: DeployTargetConfig[] = [];
  const usedSlugs = new Set<string>();
  let detectedPresetId: string | null = null;
  let globalSetup: ProjectConfigV3["runtime"]["globalSetup"] = [];
  const toolchains: Record<string, string> = pm === "pnpm" ? { pnpm: "9.15.0" } : {};
  const requireBins: string[] = [];

  if (wranglerFiles.length > 0 || hasAnyDep(rootPkg, ["wrangler", "@cloudflare/workers-types"])) {
    // Cloudflare Workers archetype
    detectedPresetId = "cloudflare-workers";
    if (rootPkg) {
      globalSetup = [{ name: "install", command: installCmd(pm) }];
    }
    const workerDirs = wranglerFiles.map((wf) => {
      const dir = path.posix.dirname(wf);
      return dir === "." ? "." : dir;
    });
    const uniqueDirs = [...new Set(workerDirs.length > 0 ? workerDirs : ["."])];
    for (const dir of uniqueDirs) {
      const pkg = dir === "." ? rootPkg : parsePackageJson(fileContents.get(`${dir}/package.json`) ?? null);
      const id = uniqueSlug(dir === "." ? "worker" : dir.split("/").pop() ?? dir, usedSlugs);
      const scripts = componentScripts(pm, dir, pkg, pkg?.name && rootPkg?.workspaces ? pkg.name : undefined);
      if (scripts.checks.length === 0 && treeSet.has(dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`)) {
        const tsconfigPath = dir === "." ? "tsconfig.json" : `${dir}/tsconfig.json`;
        scripts.checks.push({ name: "typecheck", command: `npx tsc -p ${tsconfigPath} --noEmit` });
      }
      components.push({
        id,
        name: dir === "." ? "Cloudflare Worker" : `${dir} Worker`,
        dir,
        paths: [dir === "." ? "**/*" : `${dir}/**`],
        dependsOn: [],
        setup: !rootPkg ? [{ name: "install", command: installCmd(pm), cwd: dir === "." ? undefined : dir }] : [],
        checks: scripts.checks,
        unitTests: scripts.unitTests,
        envFiles: [],
        integrations: [],
      });

      const wf = wranglerFiles.find((w) => (dir === "." ? !w.includes("/") : w.startsWith(`${dir}/`)));
      const workerName = extractWranglerName(wf ? (fileContents.get(wf) ?? null) : null) ?? `${repo}-${id}`;
      deployTargets.push({
        id: `cf-${id}`.slice(0, 64),
        name: `Cloudflare ${workerName}`,
        componentId: id,
        provider: "cloudflare-worker",
        config: {
          workerName,
          accountId: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
          apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
        },
      });
    }
  } else if (csprojFiles.length > 0) {
    // .NET backend (+ optional SPA frontend)
    detectedPresetId = "dotnet-spa-postgres";
    const firstCsproj = csprojFiles[0]!;
    toolchains.dotnet = detectDotnetMajor(fileContents.get(firstCsproj) ?? null);
    requireBins.push("dotnet");
    const beDir = path.posix.dirname(firstCsproj) === "." ? "." : path.posix.dirname(firstCsproj).split("/")[0]!;
    const beId = uniqueSlug(beDir === "." ? "backend" : beDir, usedSlugs);
    const hasTestsCsproj = blobPaths.some((p) => /\.Tests?\.csproj$/i.test(p));

    components.push({
      id: beId,
      name: ".NET Backend",
      dir: beDir,
      paths: [beDir === "." ? "**/*.cs" : `${beDir}/**`],
      dependsOn: [],
      setup: [{ name: "dotnet-restore", command: "dotnet restore", cwd: beDir === "." ? undefined : beDir }],
      checks: [{ name: "dotnet-build", command: "dotnet build --no-restore", cwd: beDir === "." ? undefined : beDir }],
      unitTests: hasTestsCsproj
        ? [{ name: "dotnet-test", command: "dotnet test --no-build", cwd: beDir === "." ? undefined : beDir }]
        : [],
      envFiles: [],
      integrations: [],
    });

    const fePkgPath = subPackageJsons.find((p) => /^(fe|frontend|client|web|apps\/web)\/package\.json$/.test(p));
    if (fePkgPath || (rootPkg && beDir !== ".")) {
      const feDir = fePkgPath ? path.posix.dirname(fePkgPath) : ".";
      const fePkg = fePkgPath ? parsePackageJson(fileContents.get(fePkgPath) ?? null) : rootPkg;
      const isAngular = hasAnyDep(fePkg, ["@angular/core"]);
      const feId = uniqueSlug(feDir === "." ? "frontend" : feDir.split("/").pop() ?? feDir, usedSlugs);
      const scripts = componentScripts(pm, feDir, fePkg);
      const verify =
        hasPlaywrightAt(feDir) || hasAnyDep(fePkg, ["@playwright/test"])
          ? buildVerifyConfig(pm, feDir, fePkg, undefined, isAngular)
          : undefined;
      components.push({
        id: feId,
        name: isAngular ? "Angular SPA" : "Frontend App",
        dir: feDir,
        paths: [feDir === "." ? "src/**" : `${feDir}/**`],
        dependsOn: [beId],
        setup: [{ name: "install-fe", command: installCmd(pm), cwd: feDir === "." ? undefined : feDir }],
        checks: scripts.checks,
        unitTests: scripts.unitTests,
        envFiles: [],
        integrations: [],
        verify,
      });
    }
  } else if (treeSet.has("pnpm-workspace.yaml") || Boolean(rootPkg?.workspaces)) {
    // Monorepo workspace packages
    detectedPresetId = "node-monorepo";
    globalSetup = [{ name: "install", command: installCmd(pm) }];

    const pkgPaths = subPackageJsons.filter((p) => p !== "package.json");
    const parsedSubs = pkgPaths
      .map((p) => ({
        dir: path.posix.dirname(p),
        pkg: parsePackageJson(fileContents.get(p) ?? null),
      }))
      .filter((entry): entry is { dir: string; pkg: ParsedPackageJson } => entry.pkg !== null);

    const idByPkgName = new Map<string, string>();
    const entriesWithIds = parsedSubs.map((entry) => {
      const id = uniqueSlug(entry.dir.split("/").pop() ?? entry.dir, usedSlugs);
      if (entry.pkg.name) idByPkgName.set(entry.pkg.name, id);
      return { ...entry, id };
    });

    const edgesByNode = new Map<string, string[]>();
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      for (const next of edgesByNode.get(from) ?? []) {
        if (reaches(next, target, seen)) return true;
      }
      return false;
    };

    for (const entry of entriesWithIds) {
      const depNames = Object.keys({
        ...entry.pkg.dependencies,
        ...entry.pkg.devDependencies,
      });
      const candidateDeps = [
        ...new Set(
          depNames
            .map((n) => idByPkgName.get(n))
            .filter((depId): depId is string => Boolean(depId && depId !== entry.id)),
        ),
      ];
      const safeDeps: string[] = [];
      for (const depId of candidateDeps) {
        if (reaches(depId, entry.id)) {
          warnings.push(`Skipped cyclic component dependency "${entry.id}" -> "${depId}" detected in package.json.`);
          continue;
        }
        safeDeps.push(depId);
      }
      edgesByNode.set(entry.id, safeDeps);

      const scripts = componentScripts(pm, entry.dir, entry.pkg, entry.pkg.name);
      const isAngular = hasAnyDep(entry.pkg, ["@angular/core"]);
      const verify =
        hasPlaywrightAt(entry.dir) || hasAnyDep(entry.pkg, ["@playwright/test"])
          ? buildVerifyConfig(pm, entry.dir, entry.pkg, entry.pkg.name, isAngular)
          : undefined;

      components.push({
        id: entry.id,
        name: entry.pkg.name ?? entry.dir,
        dir: entry.dir,
        paths: [`${entry.dir}/**`],
        dependsOn: safeDeps,
        setup: [],
        checks: scripts.checks,
        unitTests: scripts.unitTests,
        envFiles: [],
        integrations: [],
        verify,
      });
    }
  } else if (subPackageJsons.length >= 2) {
    // Split FE + BE directories without root workspace
    detectedPresetId = "fullstack-postgres";
    const sortedDirs = subPackageJsons.map((p) => ({
      dir: path.posix.dirname(p),
      pkg: parsePackageJson(fileContents.get(p) ?? null),
    }));
    const backendEntry = sortedDirs.find((d) => /^(be|backend|api|server)$/i.test(d.dir));
    const orderedDirs = backendEntry
      ? [backendEntry, ...sortedDirs.filter((d) => d !== backendEntry)]
      : sortedDirs;

    let beId: string | null = null;
    for (const entry of orderedDirs) {
      const id = uniqueSlug(entry.dir, usedSlugs);
      if (entry === backendEntry) beId = id;
      const scripts = componentScripts(pm, entry.dir, entry.pkg);
      const isAngular = hasAnyDep(entry.pkg, ["@angular/core"]);
      const verify =
        hasPlaywrightAt(entry.dir) || hasAnyDep(entry.pkg, ["@playwright/test"])
          ? buildVerifyConfig(pm, entry.dir, entry.pkg, undefined, isAngular)
          : undefined;

      components.push({
        id,
        name: entry.pkg?.name ?? entry.dir,
        dir: entry.dir,
        paths: [`${entry.dir}/**`],
        dependsOn: beId && entry !== backendEntry ? [beId] : [],
        setup: [{ name: `install-${id}`, command: installCmd(pm), cwd: entry.dir }],
        checks: scripts.checks,
        unitTests: scripts.unitTests,
        envFiles: [],
        integrations: [],
        verify,
      });
    }
  } else if (rootPkg) {
    // Single Node/SPA package
    const isSpa = hasAnyDep(rootPkg, ["vite", "react", "@angular/core", "vue", "svelte"]);
    const isAngular = hasAnyDep(rootPkg, ["@angular/core"]);
    if (isSpa) detectedPresetId = "static-spa";
    globalSetup = [{ name: "install", command: installCmd(pm) }];
    const scripts = componentScripts(pm, ".", rootPkg);
    const verify =
      hasPlaywrightAt(".") || hasAnyDep(rootPkg, ["@playwright/test"])
        ? buildVerifyConfig(pm, ".", rootPkg, undefined, isAngular)
        : undefined;

    components.push({
      id: isSpa ? "web" : "app",
      name: rootPkg.name ?? (isSpa ? "Web SPA" : "Application"),
      dir: ".",
      paths: ["**/*"],
      dependsOn: [],
      setup: [],
      checks: scripts.checks,
      unitTests: scripts.unitTests,
      envFiles: [],
      integrations: [],
      verify,
    });
  }

  if (components.length === 0) {
    warnings.push(
      "Could not detect package.json, .csproj, or wrangler config; generated a minimal fallback configuration.",
    );
    components.push({
      id: "app",
      name: repo,
      dir: ".",
      paths: ["**/*"],
      dependsOn: [],
      setup: [],
      checks: [],
      unitTests: [],
      envFiles: [],
      integrations: [],
    });
  }

  // Build reviewers appropriate for detected components
  const reviewers: ReviewerConfig[] = [];
  const frontendIds = components
    .filter((c) => /(fe|web|front|client|ui)/i.test(c.id) || Boolean(c.verify))
    .map((c) => c.id);
  const backendIds = components
    .filter((c) => /(be|api|back|server|worker)/i.test(c.id))
    .map((c) => c.id);

  if (frontendIds.length > 0) {
    reviewers.push({
      id: "frontend",
      name: "Frontend Reviewer",
      preset: "frontend",
      checklist: [
        "Verify component state, accessibility, and async error handling",
        "Check responsive layout and TypeScript types",
      ],
      appliesTo: frontendIds,
    });
  }
  if (backendIds.length > 0) {
    reviewers.push({
      id: "backend",
      name: "Backend Reviewer",
      preset: "backend",
      checklist: [
        "Verify input validation, database queries, and error handling",
        "Check auth boundaries and status codes",
      ],
      appliesTo: backendIds,
    });
  }
  reviewers.push({
    id: "security",
    name: "Security Reviewer",
    preset: "security",
    checklist: ["Audit secret handling, injection surfaces, and authorization checks"],
    appliesTo: "all",
  });

  // Build linear pipeline
  const pipeline: StageConfig[] = [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
  ];
  for (const comp of components) {
    if (comp.verify) {
      pipeline.push({
        id: `verify-${comp.id}`.slice(0, 64),
        name: `Verify ${comp.name}`,
        kind: "VERIFY_COMPONENT",
        componentId: comp.id,
        onFailure: "reject_to_dev",
        maxRejectLoops: 1,
      });
    }
  }
  pipeline.push({
    id: "agent-review",
    name: "Agent Review",
    kind: "AGENT_REVIEW",
    reviewerIds: reviewers.map((r) => r.id),
    onReject: "human_review",
  });
  pipeline.push({
    id: "human-review",
    name: "Human Review",
    kind: "HUMAN_REVIEW",
    allowMerge: true,
  });
  if (deployTargets.length > 0) {
    pipeline.push({
      id: "deploy",
      name: "Deploy",
      kind: "DEPLOY",
      deployTargetIds: deployTargets.map((d) => d.id),
    });
  }

  const suggestedConfig = ProjectConfigV3Schema.parse({
    version: 3,
    vcs: {
      provider: "github",
      createIssueOnTask: false,
      branchTemplate: "task/{{id}}-{{slug}}",
    },
    runtime: {
      image: DEFAULT_RUNTIME_IMAGE,
      toolchains,
      requireBins,
      globalSetup,
      sidecars,
    },
    components,
    contextFiles: contextFiles.length > 0 ? contextFiles : ["AGENTS.md", "CLAUDE.md"],
    reviewers,
    pipeline,
    deployTargets,
  });

  return {
    detectedPresetId,
    suggestedConfig,
    filesSampled,
    notes: warnings,
    warnings,
  };
}

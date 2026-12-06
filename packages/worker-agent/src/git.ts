import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "@sdlc-ai/shared";
import { resolveSafeRepoPath } from "./env-files.js";
import { cleanupSdlcOpenCodeFiles } from "./harness/opencode.js";
import { runCommand } from "./shell.js";

export type CheckoutMode = "default" | "branch" | "ref";

export interface SetupRepoOptions {
  gitProxyUrl: string;
  runToken: string;
  defaultBranch: string;
  branchName: string | null;
  ref?: string | null;
  commitSha?: string | null;
  checkoutMode: CheckoutMode;
  cwd: string;
  signal?: AbortSignal;
}

export interface CommitAndPushOptions {
  branchName: string;
  message: string;
  cwd: string;
  gitProxyUrl: string;
  runToken: string;
  envFilePaths?: readonly string[];
  knownSecrets?: readonly string[];
  paths?: readonly string[];
  signal?: AbortSignal;
}

export interface CommitAndPushResult {
  headSha: string | null;
  pushed: boolean;
  noChanges: boolean;
}

export class SecretScanError extends Error {
  readonly findings: readonly string[];

  constructor(findings: readonly string[]) {
    super(`Refusing to commit staged changes containing potential secrets:\n${findings.map((f) => `- ${f}`).join("\n")}`);
    this.name = "SecretScanError";
    this.findings = findings;
  }
}

async function withGitAskpass<T>(
  runToken: string,
  fn: (gitEnv: Record<string, string>) => Promise<T>,
): Promise<T> {
  const askpassPath = path.join(os.tmpdir(), `sdlc-git-askpass-${randomUUID()}.sh`);
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    '  *Username*|*username*) printf "%s\\n" "sdlc" ;;',
    '  *) printf "%s\\n" "$SDLC_GIT_ASKPASS_TOKEN" ;;',
    "esac",
    "",
  ].join("\n");

  fs.writeFileSync(askpassPath, script, { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(askpassPath, 0o700);

  try {
    return await fn({
      GIT_ASKPASS: askpassPath,
      GIT_TERMINAL_PROMPT: "0",
      SDLC_GIT_ASKPASS_TOKEN: runToken,
    });
  } finally {
    try {
      fs.unlinkSync(askpassPath);
    } catch {
      // Ignore already-removed temp askpass file.
    }
  }
}

async function runGit(
  args: readonly string[],
  cwd: string,
  extraEnv?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await runCommand("git", args, {
    cwd,
    env: extraEnv,
    timeoutMs: 5 * 60_000,
    signal,
  });
  if (res.timedOut) {
    throw new Error(`git ${args[0] ?? ""} timed out`);
  }
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

async function gitRefExists(cwd: string, ref: string): Promise<boolean> {
  const res = await runGit(["rev-parse", "--verify", "--quiet", ref], cwd);
  return res.exitCode === 0;
}

export async function setupRepo(options: SetupRepoOptions): Promise<void> {
  const { gitProxyUrl, runToken, defaultBranch, branchName, ref, commitSha, checkoutMode, cwd, signal } = options;

  if (checkoutMode === "branch" && (!branchName || branchName.trim().length === 0)) {
    throw new Error('setupRepo with checkoutMode "branch" requires branchName');
  }
  if (
    checkoutMode === "ref" &&
    (!ref || ref.trim().length === 0) &&
    (!branchName || branchName.trim().length === 0) &&
    (!commitSha || commitSha.trim().length === 0)
  ) {
    throw new Error('setupRepo with checkoutMode "ref" requires ref, branchName, or commitSha');
  }

  fs.mkdirSync(cwd, { recursive: true });
  const hasGit = fs.existsSync(path.join(cwd, ".git"));

  await withGitAskpass(runToken, async (gitEnv) => {
    if (!hasGit) {
      const parentDir = path.dirname(cwd);
      fs.mkdirSync(parentDir, { recursive: true });
      const cloneArgs = ["clone", "--quiet", gitProxyUrl, cwd];
      const cloned = await runCommand("git", cloneArgs, {
        cwd: parentDir,
        env: gitEnv,
        timeoutMs: 5 * 60_000,
        signal,
      });
      if (cloned.timedOut) throw new Error("git clone timed out");
      if (cloned.exitCode !== 0) {
        throw new Error(`git clone failed: ${redactSecrets(cloned.stderr.trim().slice(-2000), [runToken])}`);
      }
    } else {
      await runGit(["remote", "set-url", "origin", gitProxyUrl], cwd, undefined, signal);
      // Clean any stale inline extraheader auth from prior runs before fetching.
      await runGit(["config", "--unset-all", "http.extraheader"], cwd, undefined, signal).catch(() => undefined);
      await runGit(["reset", "--hard", "-q"], cwd, undefined, signal).catch(() => undefined);
      await runGit(["clean", "-fd", "-q"], cwd, undefined, signal).catch(() => undefined);
      const fetched = await runGit(["fetch", "--quiet", "--prune", "origin"], cwd, gitEnv, signal);
      if (fetched.exitCode !== 0) {
        throw new Error(`git fetch failed: ${redactSecrets(fetched.stderr.trim().slice(-2000), [runToken])}`);
      }
    }

    if (checkoutMode === "branch" && branchName) {
      // Ensure origin/<branchName> is fetched even if a shallow/single-branch clone was used.
      await runGit(
        ["fetch", "--quiet", "origin", `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`],
        cwd,
        gitEnv,
        signal,
      ).catch(() => undefined);
    }

    if (checkoutMode === "ref") {
      const targetRef = ref?.trim() || branchName?.trim() || null;
      if (commitSha?.trim()) {
        await runGit(["fetch", "--quiet", "origin", commitSha.trim()], cwd, gitEnv, signal).catch(() => undefined);
      }
      if (targetRef) {
        if (targetRef.startsWith("refs/")) {
          await runGit(
            ["fetch", "--quiet", "origin", `+${targetRef}:refs/remotes/origin/sdlc-e2e-target`],
            cwd,
            gitEnv,
            signal,
          ).catch(() => undefined);
        } else {
          await runGit(
            ["fetch", "--quiet", "origin", `+refs/heads/${targetRef}:refs/remotes/origin/${targetRef}`],
            cwd,
            gitEnv,
            signal,
          ).catch(() => undefined);
          await runGit(
            ["fetch", "--quiet", "origin", `+refs/tags/${targetRef}:refs/tags/${targetRef}`],
            cwd,
            gitEnv,
            signal,
          ).catch(() => undefined);
        }
      }
    }
  });

  // Ensure no stale auth config remains in .git/config.
  await runGit(["config", "--unset-all", "http.extraheader"], cwd, undefined, signal).catch(() => undefined);

  const setName = await runGit(["config", "user.name", "SDLC Agent"], cwd, undefined, signal);
  if (setName.exitCode !== 0) {
    throw new Error(`Failed to set git user.name: ${setName.stderr.trim()}`);
  }
  const setEmail = await runGit(["config", "user.email", "agent@sdlc.local"], cwd, undefined, signal);
  if (setEmail.exitCode !== 0) {
    throw new Error(`Failed to set git user.email: ${setEmail.stderr.trim()}`);
  }

  if (checkoutMode === "default") {
    const remoteDefault = `origin/${defaultBranch}`;
    const hasRemoteDefault = await gitRefExists(cwd, `refs/remotes/${remoteDefault}`);
    const checkout = hasRemoteDefault
      ? await runGit(["checkout", "-q", "-B", defaultBranch, remoteDefault], cwd, undefined, signal)
      : await runGit(["checkout", "-q", defaultBranch], cwd, undefined, signal);
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout ${defaultBranch} failed: ${checkout.stderr.trim()}`);
    }
    return;
  }

  if (checkoutMode === "ref") {
    const targetRef = ref?.trim() || branchName?.trim() || null;
    const shaCandidate = commitSha?.trim() || null;
    let resolvedTarget: string | null = null;

    if (shaCandidate && (await gitRefExists(cwd, `${shaCandidate}^{commit}`))) {
      resolvedTarget = shaCandidate;
    } else if (targetRef) {
      if (targetRef.startsWith("refs/") && (await gitRefExists(cwd, "refs/remotes/origin/sdlc-e2e-target"))) {
        resolvedTarget = "refs/remotes/origin/sdlc-e2e-target";
      } else if (await gitRefExists(cwd, `refs/remotes/origin/${targetRef}`)) {
        resolvedTarget = `origin/${targetRef}`;
      } else if (await gitRefExists(cwd, `refs/tags/${targetRef}`)) {
        resolvedTarget = `refs/tags/${targetRef}`;
      } else if (await gitRefExists(cwd, `${targetRef}^{commit}`)) {
        resolvedTarget = targetRef;
      }
    }

    if (!resolvedTarget) {
      throw new Error(`Failed to resolve git ref "${shaCandidate ?? targetRef ?? ""}"`);
    }

    const checkout = await runGit(["checkout", "--detach", "--force", "-q", resolvedTarget], cwd, undefined, signal);
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout ${resolvedTarget} failed: ${checkout.stderr.trim()}`);
    }
    return;
  }

  const targetBranch = branchName as string;
  const remoteBranch = `origin/${targetBranch}`;
  if (await gitRefExists(cwd, `refs/remotes/${remoteBranch}`)) {
    const checkout = await runGit(["checkout", "-q", "-B", targetBranch, remoteBranch], cwd, undefined, signal);
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout ${targetBranch} failed: ${checkout.stderr.trim()}`);
    }
    return;
  }

  const remoteDefault = `origin/${defaultBranch}`;
  const baseRef = (await gitRefExists(cwd, `refs/remotes/${remoteDefault}`))
    ? remoteDefault
    : (await gitRefExists(cwd, `refs/heads/${defaultBranch}`))
      ? defaultBranch
      : "HEAD";
  const checkout = await runGit(["checkout", "-q", "-B", targetBranch, baseRef], cwd, undefined, signal);
  if (checkout.exitCode !== 0) {
    throw new Error(`git checkout -B ${targetBranch} failed: ${checkout.stderr.trim()}`);
  }
}

async function resolveCompareBase(defaultBranch: string, cwd: string): Promise<string | null> {
  if (await gitRefExists(cwd, `refs/remotes/origin/${defaultBranch}`)) {
    return `origin/${defaultBranch}`;
  }
  if (await gitRefExists(cwd, `refs/heads/${defaultBranch}`)) {
    return defaultBranch;
  }
  if (await gitRefExists(cwd, "HEAD~1")) {
    return "HEAD~1";
  }
  return null;
}

function isOpencodePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized === ".opencode" || normalized.startsWith(".opencode/");
}

function isSdlcOpencodeAgentPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return /^\.opencode\/agent\/sdlc-[^/]+\.md$/i.test(normalized);
}

export async function getChangedFiles(defaultBranch: string, cwd: string): Promise<string[]> {
  const out = new Set<string>();
  const base = await resolveCompareBase(defaultBranch, cwd);

  if (base) {
    const diff = await runGit(["diff", "--name-only", `${base}...HEAD`], cwd);
    if (diff.exitCode === 0) {
      for (const line of diff.stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && !isOpencodePath(trimmed)) out.add(trimmed);
      }
    }
  }

  const unstaged = await runGit(["diff", "--name-only"], cwd);
  if (unstaged.exitCode === 0) {
    for (const line of unstaged.stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !isOpencodePath(trimmed)) out.add(trimmed);
    }
  }

  const staged = await runGit(["diff", "--cached", "--name-only"], cwd);
  if (staged.exitCode === 0) {
    for (const line of staged.stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !isOpencodePath(trimmed)) out.add(trimmed);
    }
  }

  const status = await runGit(["status", "--porcelain=v1", "-z", "--", ".", ":!.opencode"], cwd);
  if (status.exitCode === 0) {
    const tokens = status.stdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || !/^[A-Z?! ]{2} /.test(entry)) continue;
      const x = entry[0];
      const y = entry[1];
      const filePath = entry.slice(3).trim();
      if (filePath && !isOpencodePath(filePath)) out.add(filePath);
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        // Rename/copy entries carry a second NUL-terminated source path token.
        i += 1;
      }
    }
  }

  return [...out];
}

export async function getDiff(defaultBranch: string, cwd: string, maxChars = 80_000): Promise<string> {
  const base = await resolveCompareBase(defaultBranch, cwd);
  let diffText = "";

  if (base) {
    const diff = await runGit(["diff", `${base}...HEAD`, "--", ".", ":!.opencode"], cwd);
    if (diff.exitCode === 0) {
      diffText += diff.stdout;
    }
  } else {
    const working = await runGit(["diff", "--", ".", ":!.opencode"], cwd);
    if (working.exitCode === 0) {
      diffText += working.stdout;
    }
  }

  const untracked = await runGit(["ls-files", "--others", "--exclude-standard", "--", ".", ":!.opencode"], cwd);
  if (untracked.exitCode === 0) {
    const files = untracked.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isOpencodePath(s));
    if (files.length > 0) {
      diffText += "\n---UNTRACKED---\n";
      for (const rel of files) {
        try {
          const abs = resolveSafeRepoPath(cwd, rel);
          const snippet = fs.readFileSync(abs, "utf8").slice(0, 20_000);
          diffText += `+++ untracked: ${rel}\n${snippet}\n`;
        } catch {
          // Ignore unreadable or non-repo paths.
        }
      }
    }
  }

  if (diffText.length > maxChars) {
    return `${diffText.slice(0, maxChars)}\n\n[diff truncated from ${diffText.length} chars; inspect branch locally for full diff]`;
  }
  return diffText;
}

interface SecretPattern {
  name: string;
  regex: RegExp;
}

const BUILTIN_SECRET_PATTERNS: readonly SecretPattern[] = [
  { name: "private key header", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:ghp|gho)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/ },
  { name: "Anthropic/OpenAI key", regex: /\b(?:sk-ant|sk-proj)-[A-Za-z0-9\-_]{10,}\b/ },
];

export function scanDiffTextForSecrets(diffText: string, knownSecrets: readonly string[]): string[] {
  const findings: string[] = [];
  let currentFile = "<unknown>";

  const filteredKnown = knownSecrets.filter((s) => s.length >= 8);

  for (const rawLine of diffText.split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim() || "<unknown>";
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      continue;
    }
    if (!rawLine.startsWith("+")) {
      continue;
    }

    const addedLine = rawLine.slice(1);
    for (const secret of filteredKnown) {
      if (addedLine.includes(secret)) {
        findings.push(`known secret value matched in ${currentFile} (<REDACTED>)`);
      }
    }
    for (const pattern of BUILTIN_SECRET_PATTERNS) {
      if (pattern.regex.test(addedLine)) {
        findings.push(`${pattern.name} detected in ${currentFile} (<REDACTED>)`);
      }
    }
  }

  return [...new Set(findings)];
}

export async function scanSecretsInStagedDiff(cwd: string, knownSecrets: readonly string[] = []): Promise<void> {
  const staged = await runGit(["diff", "--cached", "--no-color"], cwd);
  if (staged.exitCode !== 0) {
    throw new Error(`git diff --cached failed: ${staged.stderr.trim()}`);
  }
  const findings = scanDiffTextForSecrets(staged.stdout, knownSecrets);
  if (findings.length > 0) {
    throw new SecretScanError(findings);
  }
}

const SAFE_ENV_TEMPLATE_FILES = new Set([".env.example", ".env.sample", ".env.template"]);

function isSensitiveEnvBasename(filePath: string): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  if (SAFE_ENV_TEMPLATE_FILES.has(base)) return false;
  return base === ".env" || base.startsWith(".env.");
}

export async function commitAndPush(options: CommitAndPushOptions): Promise<CommitAndPushResult> {
  const {
    branchName,
    message,
    cwd,
    gitProxyUrl,
    runToken,
    envFilePaths = [],
    knownSecrets = [],
    paths,
    signal,
  } = options;

  for (const rel of envFilePaths) {
    try {
      const abs = resolveSafeRepoPath(cwd, rel);
      fs.unlinkSync(abs);
    } catch {
      // Ignore already-deleted ephemeral env files.
    }
  }

  // Remove only SDLC-generated .opencode/agent/sdlc-*.md files (preserve any repo-tracked .opencode/ files).
  await cleanupSdlcOpenCodeFiles(cwd);

  const trackedOpencode = new Set<string>();
  const lsOpencode = await runGit(["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ".opencode"], cwd, undefined, signal);
  if (lsOpencode.exitCode === 0) {
    for (const p of lsOpencode.stdout.split("\0")) {
      if (p) trackedOpencode.add(p);
    }
  }

  if (paths && paths.length > 0) {
    const add = await runGit(["add", "--", ...paths], cwd, undefined, signal);
    if (add.exitCode !== 0) {
      throw new Error(`git add failed: ${add.stderr.trim()}`);
    }
  } else {
    const add = await runGit(["add", "-A"], cwd, undefined, signal);
    if (add.exitCode !== 0) {
      throw new Error(`git add -A failed: ${add.stderr.trim()}`);
    }
  }

  // Unstage any accidental ephemeral envFiles, untracked .opencode/, SDLC agent files, or untracked .env* files.
  const unstagePaths = new Set<string>(envFilePaths);
  const stagedNames = await runGit(["diff", "--cached", "--name-only", "-z"], cwd, undefined, signal);
  if (stagedNames.exitCode === 0) {
    for (const filePath of stagedNames.stdout.split("\0")) {
      if (!filePath) continue;
      if (
        isSdlcOpencodeAgentPath(filePath) ||
        (isOpencodePath(filePath) && !trackedOpencode.has(filePath)) ||
        isSensitiveEnvBasename(filePath)
      ) {
        unstagePaths.add(filePath);
      }
    }
  }
  if (unstagePaths.size > 0) {
    await runGit(["reset", "-q", "HEAD", "--", ...unstagePaths], cwd, undefined, signal).catch(() => undefined);
  }

  await scanSecretsInStagedDiff(cwd, knownSecrets);

  const cachedQuiet = await runGit(["diff", "--cached", "--quiet"], cwd, undefined, signal);
  let noChanges = true;
  if (cachedQuiet.exitCode === 1) {
    noChanges = false;
    const commit = await runGit(["commit", "-q", "-m", message], cwd, undefined, signal);
    if (commit.exitCode !== 0) {
      throw new Error(`git commit failed: ${commit.stderr.trim()}`);
    }
  } else if (cachedQuiet.exitCode !== 0) {
    throw new Error(`git diff --cached --quiet failed: ${cachedQuiet.stderr.trim()}`);
  }

  await withGitAskpass(runToken, async (gitEnv) => {
    await runGit(["remote", "set-url", "origin", gitProxyUrl], cwd, undefined, signal);
    const push = await runGit(
      ["push", "-q", "origin", `HEAD:refs/heads/${branchName}`],
      cwd,
      gitEnv,
      signal,
    );
    if (push.exitCode !== 0) {
      throw new Error(`git push failed: ${redactSecrets(push.stderr.trim().slice(-2000), [runToken])}`);
    }
  });

  const rev = await runGit(["rev-parse", "HEAD"], cwd, undefined, signal);
  const headSha = rev.exitCode === 0 ? rev.stdout.trim() || null : null;
  return { headSha, pushed: !noChanges, noChanges };
}

export async function getHeadSha(cwd: string, signal?: AbortSignal): Promise<string | null> {
  if (!fs.existsSync(path.join(cwd, ".git"))) return null;
  const rev = await runGit(["rev-parse", "HEAD"], cwd, undefined, signal);
  if (rev.exitCode !== 0) return null;
  const sha = rev.stdout.trim();
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

export interface SyncWorkspaceBranchOptions {
  gitProxyUrl: string;
  runToken: string;
  defaultBranch: string;
  branchName: string;
  expectedHeadSha?: string | null;
  cwd: string;
  signal?: AbortSignal;
}

/**
 * Ensures `/workspace` is checked out on `branchName` (at `expectedHeadSha` if
 * provided) without wiping gitignored dependencies (`node_modules`, build caches).
 */
export async function syncWorkspaceBranch(options: SyncWorkspaceBranchOptions): Promise<string | null> {
  const { gitProxyUrl, runToken, defaultBranch, branchName, expectedHeadSha, cwd, signal } = options;
  if (!fs.existsSync(path.join(cwd, ".git"))) {
    await setupRepo({
      gitProxyUrl,
      runToken,
      defaultBranch,
      branchName,
      checkoutMode: "branch",
      cwd,
      signal,
    });
    return getHeadSha(cwd, signal);
  }

  const currentBranchRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd, undefined, signal);
  const currentBranch = currentBranchRes.exitCode === 0 ? currentBranchRes.stdout.trim() : "";
  const currentSha = await getHeadSha(cwd, signal);

  if (
    expectedHeadSha &&
    currentSha &&
    currentSha.toLowerCase() === expectedHeadSha.toLowerCase() &&
    currentBranch === branchName
  ) {
    // Already at exact expected commit on target branch; reset only tracked modifications.
    await runGit(["reset", "--hard", "-q", "HEAD"], cwd, undefined, signal);
    return currentSha;
  }

  await withGitAskpass(runToken, async (gitEnv) => {
    await runGit(["remote", "set-url", "origin", gitProxyUrl], cwd, undefined, signal);
    await runGit(["config", "--unset-all", "http.extraheader"], cwd, undefined, signal).catch(() => undefined);
    await runGit(["fetch", "--quiet", "--prune", "origin"], cwd, gitEnv, signal);
    await runGit(
      ["fetch", "--quiet", "origin", `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`],
      cwd,
      gitEnv,
      signal,
    ).catch(() => undefined);
  });

  await runGit(["reset", "--hard", "-q"], cwd, undefined, signal).catch(() => undefined);

  if (expectedHeadSha && (await gitRefExists(cwd, expectedHeadSha))) {
    const checkout = await runGit(["checkout", "-q", "-B", branchName, expectedHeadSha], cwd, undefined, signal);
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout ${branchName} (${expectedHeadSha}) failed: ${checkout.stderr.trim()}`);
    }
    return getHeadSha(cwd, signal);
  }

  const remoteBranch = `origin/${branchName}`;
  if (await gitRefExists(cwd, `refs/remotes/${remoteBranch}`)) {
    const checkout = await runGit(["checkout", "-q", "-B", branchName, remoteBranch], cwd, undefined, signal);
    if (checkout.exitCode !== 0) {
      throw new Error(`git checkout ${branchName} failed: ${checkout.stderr.trim()}`);
    }
    return getHeadSha(cwd, signal);
  }

  const remoteDefault = `origin/${defaultBranch}`;
  const baseRef = (await gitRefExists(cwd, `refs/remotes/${remoteDefault}`))
    ? remoteDefault
    : (await gitRefExists(cwd, `refs/heads/${defaultBranch}`))
      ? defaultBranch
      : "HEAD";
  const checkout = await runGit(["checkout", "-q", "-B", branchName, baseRef], cwd, undefined, signal);
  if (checkout.exitCode !== 0) {
    throw new Error(`git checkout -B ${branchName} failed: ${checkout.stderr.trim()}`);
  }
  return getHeadSha(cwd, signal);
}

export interface EnsureDetachedWorktreeOptions {
  repoDir: string;
  worktreePath: string;
  targetSha?: string | null;
  branchName?: string | null;
  defaultBranch: string;
  gitProxyUrl: string;
  runToken: string;
  signal?: AbortSignal;
}

/**
 * Creates or reuses an isolated clean detached git worktree for read-only stages
 * (`PLANNING`, `AGENT_REVIEW`) so untracked/build files in `/workspace` never leak.
 */
export async function ensureDetachedWorktree(options: EnsureDetachedWorktreeOptions): Promise<string> {
  const { repoDir, worktreePath, targetSha, branchName, defaultBranch, gitProxyUrl, runToken, signal } = options;

  const needFetch =
    !targetSha ||
    !(await gitRefExists(repoDir, targetSha)) ||
    !(await gitRefExists(repoDir, `refs/remotes/origin/${defaultBranch}`));

  if (needFetch) {
    await withGitAskpass(runToken, async (gitEnv) => {
      await runGit(["remote", "set-url", "origin", gitProxyUrl], repoDir, undefined, signal);
      await runGit(["fetch", "--quiet", "--prune", "origin"], repoDir, gitEnv, signal);
      if (branchName) {
        await runGit(
          ["fetch", "--quiet", "origin", `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`],
          repoDir,
          gitEnv,
          signal,
        ).catch(() => undefined);
      }
    });
  }

  let resolvedRef = targetSha && (await gitRefExists(repoDir, targetSha)) ? targetSha : null;
  if (!resolvedRef && branchName && (await gitRefExists(repoDir, `refs/remotes/origin/${branchName}`))) {
    resolvedRef = `origin/${branchName}`;
  }
  if (!resolvedRef && (await gitRefExists(repoDir, `refs/remotes/origin/${defaultBranch}`))) {
    resolvedRef = `origin/${defaultBranch}`;
  }
  if (!resolvedRef) {
    resolvedRef = "HEAD";
  }

  const shaRes = await runGit(["rev-parse", resolvedRef], repoDir, undefined, signal);
  if (shaRes.exitCode !== 0) {
    throw new Error(`Failed to resolve ref "${resolvedRef}" for detached worktree`);
  }
  const resolvedSha = shaRes.stdout.trim();

  if (fs.existsSync(worktreePath)) {
    const existingSha = await getHeadSha(worktreePath, signal).catch(() => null);
    if (existingSha && existingSha.toLowerCase() === resolvedSha.toLowerCase()) {
      return resolvedSha;
    }
    await removeWorktree(repoDir, worktreePath);
  }

  await runGit(["worktree", "prune"], repoDir, undefined, signal).catch(() => undefined);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const addRes = await runGit(
    ["worktree", "add", "--detach", "--force", worktreePath, resolvedSha],
    repoDir,
    undefined,
    signal,
  );
  if (addRes.exitCode !== 0) {
    throw new Error(`git worktree add failed: ${addRes.stderr.trim()}`);
  }
  return resolvedSha;
}

export async function removeWorktree(repoDir: string, worktreePath: string): Promise<void> {
  if (fs.existsSync(path.join(repoDir, ".git"))) {
    await runGit(["worktree", "remove", "--force", worktreePath], repoDir).catch(() => undefined);
    await runGit(["worktree", "prune"], repoDir).catch(() => undefined);
  }
  fs.rmSync(worktreePath, { recursive: true, force: true });
}

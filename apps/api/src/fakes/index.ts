import { randomBytes } from "node:crypto";
import type {
  ArtifactType,
  DeployProviderKind,
  DeployTargetConfig,
  GitHubWorkflowSummary,
  RunSpec,
  TokenUsage,
  WorkerChatBatch,
  WorkerChatEventInput,
  WorkerCommandResult,
  WorkerCompletePayload,
  WorkerControlResponse,
  WorkerLogBatch,
  WorkerStateReport,
} from "@sdlc-ai/shared";
import type { ProxyUsageDelta } from "../routes/llm-usage-tap.js";
import type { SandboxImageStatus } from "@sdlc-ai/shared";
import type {
  DeployPollContext,
  DeployPollResult,
  DeployProvider,
  ExecutionHandle,
  ExecutionPlane,
  ExecutionPlaneCapabilities,
  ExecutionStatus,
  LaunchRunRequest,
  PreviewEndpoint,
  VcsCheckRun,
  VcsConnectionStatus,
  VcsCreateIssueInput,
  VcsCreateOrUpdatePrInput,
  VcsIssueDetail,
  VcsIssueRef,
  VcsMergePrInput,
  VcsPrDetail,
  VcsPrRef,
  VcsProvider,
} from "../ports.js";

function fakeSha(): string {
  return randomBytes(20).toString("hex");
}

export class FakeVcsProvider implements VcsProvider {
  readonly branches = new Set<string>();
  readonly changedFilesByBranch = new Map<string, string[]>();
  readonly branchShas = new Map<string, string>();
  readonly checksByRef = new Map<string, VcsCheckRun[]>();
  readonly comments: Array<{ id: number; targetNumber: number; body: string }> = [];
  readonly log: string[] = [];
  workflows: GitHubWorkflowSummary[] = [
    {
      id: 1,
      name: "CI",
      path: ".github/workflows/ci.yaml",
      state: "active",
      htmlUrl: "https://github.com/fake/repo/actions/workflows/ci.yaml",
      triggers: ["pull_request"],
      runsOnPullRequest: true,
    },
  ];

  private issueSeq = 1000;
  private pullSeq = 1000;
  private commentSeq = 5000;
  private readonly issues = new Map<number, VcsIssueDetail>();
  private readonly pulls = new Map<number, VcsPrDetail>();

  private readonly injectedFailures = new Map<keyof VcsProvider, Error[]>();

  constructor(
    readonly owner = "fake",
    readonly repo = "repo",
  ) {}

  /** Test hook: the next `times` calls of `method` reject with `error`. */
  failNext(method: keyof VcsProvider, error: Error, times = 1): void {
    const queue = this.injectedFailures.get(method) ?? [];
    for (let i = 0; i < times; i += 1) queue.push(error);
    this.injectedFailures.set(method, queue);
  }

  private throwInjected(method: keyof VcsProvider): void {
    const next = this.injectedFailures.get(method)?.shift();
    if (next) throw next;
  }

  setBranchChangedFiles(branch: string, files: string[]): void {
    this.branches.add(branch);
    if (!this.branchShas.has(branch)) {
      this.branchShas.set(branch, fakeSha());
    }
    this.changedFilesByBranch.set(branch, [...files]);
  }

  setBranchHeadSha(branch: string, sha: string): void {
    this.branches.add(branch);
    this.branchShas.set(branch, sha);
  }

  setCommitChecks(ref: string, checks: VcsCheckRun[]): void {
    this.checksByRef.set(ref, [...checks]);
  }

  setWorkflows(workflows: GitHubWorkflowSummary[]): void {
    this.workflows = [...workflows];
  }

  async createIssue(input: VcsCreateIssueInput, _token: string): Promise<VcsIssueRef> {
    const number = ++this.issueSeq;
    const url = `https://github.com/${input.owner}/${input.repo}/issues/${number}`;
    this.issues.set(number, {
      number,
      title: input.title,
      body: input.body,
      url,
      state: "open",
    });
    this.log.push(`issue #${number}: ${input.title}`);
    return { number, url };
  }

  async getIssue(input: { owner: string; repo: string; issueNumber: number }, _token: string): Promise<VcsIssueDetail> {
    const existing = this.issues.get(input.issueNumber);
    if (existing) return existing;
    return {
      number: input.issueNumber,
      title: `Fake issue #${input.issueNumber}`,
      body: `Fake issue body #${input.issueNumber}`,
      url: `https://github.com/${input.owner}/${input.repo}/issues/${input.issueNumber}`,
      state: "open",
    };
  }

  async commentOnIssue(
    input: { owner: string; repo: string; issueNumber: number; body: string },
    _token: string,
  ): Promise<{ id: number; url: string }> {
    const id = ++this.commentSeq;
    this.comments.push({ id, targetNumber: input.issueNumber, body: input.body });
    this.log.push(`comment on issue #${input.issueNumber}`);
    return {
      id,
      url: `https://github.com/${input.owner}/${input.repo}/issues/${input.issueNumber}#issuecomment-${id}`,
    };
  }

  async closeIssue(input: { owner: string; repo: string; issueNumber: number }, _token: string): Promise<void> {
    const existing = this.issues.get(input.issueNumber);
    if (existing) existing.state = "closed";
    this.log.push(`closed issue #${input.issueNumber}`);
  }

  async createOrUpdatePr(input: VcsCreateOrUpdatePrInput, _token: string): Promise<VcsPrRef> {
    this.throwInjected("createOrUpdatePr");
    this.branches.add(input.head);
    if (!this.branchShas.has(input.head)) {
      this.branchShas.set(input.head, fakeSha());
    }
    for (const pr of this.pulls.values()) {
      if (pr.head === input.head && pr.state === "open") {
        pr.title = input.title;
        pr.body = input.body;
        this.log.push(`updated pr #${pr.number}: ${input.title}`);
        return { number: pr.number, url: pr.url, created: false };
      }
    }
    const number = ++this.pullSeq;
    const url = `https://github.com/${input.owner}/${input.repo}/pull/${number}`;
    this.pulls.set(number, {
      number,
      title: input.title,
      body: input.body,
      url,
      state: "open",
      head: input.head,
      base: input.base,
      merged: false,
    });
    this.log.push(`pr #${number}: ${input.title}`);
    return { number, url, created: true };
  }

  async getPullRequest(
    input: { owner: string; repo: string; pullNumber: number },
    _token: string,
  ): Promise<VcsPrDetail> {
    this.throwInjected("getPullRequest");
    const existing = this.pulls.get(input.pullNumber);
    if (existing) return existing;
    return {
      number: input.pullNumber,
      title: `Fake PR #${input.pullNumber}`,
      body: `Fake PR body #${input.pullNumber}`,
      url: `https://github.com/${input.owner}/${input.repo}/pull/${input.pullNumber}`,
      state: "open",
      head: `task/fake-pr-${input.pullNumber}`,
      base: "main",
      merged: false,
    };
  }

  async commentOnPr(
    input: { owner: string; repo: string; pullNumber: number; body: string },
    _token: string,
  ): Promise<{ id: number; url: string }> {
    const id = ++this.commentSeq;
    this.comments.push({ id, targetNumber: input.pullNumber, body: input.body });
    this.log.push(`comment on pr #${input.pullNumber}`);
    return {
      id,
      url: `https://github.com/${input.owner}/${input.repo}/pull/${input.pullNumber}#issuecomment-${id}`,
    };
  }

  async closePullRequest(input: { owner: string; repo: string; pullNumber: number }, _token: string): Promise<void> {
    const existing = this.pulls.get(input.pullNumber);
    if (existing) existing.state = "closed";
    this.log.push(`closed pr #${input.pullNumber}`);
  }

  /** Like GitHub, a second merge of the same PR is refused; callers must read the PR state to recover. */
  async mergePr(input: VcsMergePrInput, _token: string): Promise<{ sha: string }> {
    this.throwInjected("mergePr");
    const existing = this.pulls.get(input.pullNumber);
    if (existing?.merged) {
      throw Object.assign(new Error("Pull Request is not mergeable"), { status: 405 });
    }
    const sha = fakeSha();
    if (existing) {
      existing.merged = true;
      existing.state = "closed";
      existing.mergeCommitSha = sha;
    }
    this.log.push(`merged pr #${input.pullNumber}`);
    return { sha };
  }

  async deleteBranch(input: { owner: string; repo: string; branch: string }, _token: string): Promise<void> {
    this.branches.delete(input.branch);
  }

  async branchExists(input: { owner: string; repo: string; branch: string }, _token: string): Promise<boolean> {
    return this.branches.has(input.branch);
  }

  async getBranchHeadSha(
    input: { owner: string; repo: string; branch: string },
    _token: string,
  ): Promise<string | null> {
    if (!this.branches.has(input.branch) && !this.branchShas.has(input.branch)) {
      return null;
    }
    let sha = this.branchShas.get(input.branch);
    if (!sha) {
      sha = fakeSha();
      this.branchShas.set(input.branch, sha);
    }
    return sha;
  }

  async getDefaultBranchSha(
    _input: { owner: string; repo: string; defaultBranch: string },
    _token: string,
  ): Promise<string> {
    this.throwInjected("getDefaultBranchSha");
    return fakeSha();
  }

  async listChangedFilesOnBranch(
    input: { owner: string; repo: string; base: string; head: string },
    _token: string,
  ): Promise<string[]> {
    return this.changedFilesByBranch.get(input.head) ?? ["src/index.ts"];
  }

  async getPullRequestFiles(
    input: { owner: string; repo: string; pullNumber: number },
    _token: string,
  ): Promise<string[]> {
    const pr = this.pulls.get(input.pullNumber);
    if (pr && this.changedFilesByBranch.has(pr.head)) {
      return this.changedFilesByBranch.get(pr.head)!;
    }
    return ["src/index.ts"];
  }

  async listCommitChecks(
    input: { owner: string; repo: string; ref: string },
    _token: string,
  ): Promise<VcsCheckRun[]> {
    const configured = this.checksByRef.get(input.ref);
    if (configured) return [...configured];
    return [
      {
        id: "fake-check-1",
        name: "ci",
        source: "check_run",
        status: "completed",
        conclusion: "success",
        htmlUrl: `https://github.com/${input.owner}/${input.repo}/runs/1`,
        title: "CI Passed",
        summary: null,
        annotations: [],
      },
    ];
  }

  async listWorkflows(
    _input: { owner: string; repo: string; ref?: string },
    _token: string,
  ): Promise<GitHubWorkflowSummary[]> {
    return [...this.workflows];
  }

  async testConnection(_input: { owner: string; repo: string }, _token: string): Promise<VcsConnectionStatus> {
    return { ok: true, login: "fake-bot" };
  }
}

export class FakeDeployProvider implements DeployProvider {
  private readonly polls = new Map<string, number>();

  constructor(
    private readonly url: string,
    readonly id: DeployProviderKind = "http-health",
  ) {}

  async triggerOrPoll(
    target: DeployTargetConfig,
    commitSha: string,
    _context: DeployPollContext,
  ): Promise<DeployPollResult> {
    const key = `${target.id}:${commitSha}`;
    const n = (this.polls.get(key) ?? 0) + 1;
    this.polls.set(key, n);
    return {
      status: n < 2 ? "BUILDING" : "LIVE",
      url: target.config.url ?? target.config.healthUrl ?? this.url,
      providerRef: `fake-${target.id}-${commitSha.slice(0, 7)}`,
    };
  }
}

export interface FakeExecutionCallbacks {
  getRunSpec(runId: string): Promise<RunSpec | null>;
  onLogs(runId: string, batch: WorkerLogBatch): Promise<void>;
  onChat?(runId: string, batch: WorkerChatBatch): Promise<void>;
  onComplete(runId: string, payload: WorkerCompletePayload): Promise<void>;
  getRunControl?(runId: string): Promise<WorkerControlResponse | null>;
  onRunState?(runId: string, report: WorkerStateReport): Promise<void>;
  onProxyUsage?(runId: string, delta: ProxyUsageDelta): Promise<void>;
  onPreviewReady?(runId: string, payload: { targetPort: number; bridgePort: number }): Promise<void>;
  uploadArtifact?(input: {
    orgId: string;
    runId: string;
    taskId: string;
    projectId: string;
    stageId: string;
    runScope?: "task" | "e2e";
    type: ArtifactType;
    name: string;
    contentType: string;
    body: Buffer | string;
  }): Promise<void>;
}

interface FakeRunEntry {
  state: "RUNNING" | "EXITED";
  exitCode: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

export class FakeExecutionPlane implements ExecutionPlane {
  readonly kind = "fake" as const;
  readonly capabilities: ExecutionPlaneCapabilities = {
    survivesApiRestart: false,
    reconcileGraceMs: 15_000,
  };

  private readonly runs = new Map<string, FakeRunEntry>();
  private readonly vcsByProject = new Map<string, FakeVcsProvider>();
  private readonly manualStageKeys = new Set<string>();
  private readonly fakePreviewEndpoints = new Map<string, PreviewEndpoint>();
  private callbacks: FakeExecutionCallbacks | null = null;
  private readonly stepDelayMs: number;
  private readonly pauseableStepDelayMs: number;

  constructor(options?: { stepDelayMs?: number; pauseableStepDelayMs?: number }) {
    this.stepDelayMs = options?.stepDelayMs ?? 60;
    this.pauseableStepDelayMs = options?.pauseableStepDelayMs ?? 150;
  }

  /** Overrides the upstream endpoint returned for a fake preview executionRef. */
  setPreviewEndpoint(executionRef: string, endpoint: PreviewEndpoint): void {
    this.fakePreviewEndpoints.set(executionRef, endpoint);
  }

  /** Prevents scripted auto-completion for `(taskId, stageId)` so tests can drive `onWorkerComplete` directly. */
  setManualCompletion(taskId: string, stageId: string, enabled = true): void {
    const key = `${taskId}:${stageId}`;
    if (enabled) {
      this.manualStageKeys.add(key);
    } else {
      this.manualStageKeys.delete(key);
    }
  }

  setCallbacks(callbacks: FakeExecutionCallbacks): void {
    this.callbacks = callbacks;
  }

  registerVcs(projectId: string, vcs: FakeVcsProvider): void {
    this.vcsByProject.set(projectId, vcs);
  }

  async launch(req: LaunchRunRequest): Promise<ExecutionHandle> {
    const executionRef = `fake-${req.runId}`;
    const entry: FakeRunEntry = {
      state: "RUNNING",
      exitCode: null,
      timer: null,
      cancelled: false,
    };
    this.runs.set(executionRef, entry);
    if (req.publishPort !== undefined && !this.fakePreviewEndpoints.has(executionRef)) {
      this.fakePreviewEndpoints.set(executionRef, { host: "127.0.0.1", port: req.publishPort });
    }

    entry.timer = setTimeout(() => {
      void this.runScriptedWorker(req, executionRef, entry).catch((err) => {
        console.error(`[fake-plane] scripted worker for run ${req.runId} failed:`, err);
      });
    }, this.stepDelayMs);
    entry.timer.unref?.();

    return { executionRef };
  }

  async stop(executionRef: string): Promise<void> {
    const entry = this.runs.get(executionRef);
    if (!entry) return;
    entry.cancelled = true;
    entry.state = "EXITED";
    entry.exitCode = 137;
    this.fakePreviewEndpoints.delete(executionRef);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  async inspect(executionRef: string): Promise<ExecutionStatus> {
    const entry = this.runs.get(executionRef);
    if (!entry) return { state: "MISSING" };
    if (entry.state === "RUNNING") return { state: "RUNNING", exitCode: null, error: null };
    return { state: "EXITED", exitCode: entry.exitCode, error: null };
  }

  async resolvePreviewEndpoint(executionRef: string, containerPort: number): Promise<PreviewEndpoint | null> {
    const entry = this.runs.get(executionRef);
    if (!entry || entry.state !== "RUNNING") return null;
    return this.fakePreviewEndpoints.get(executionRef) ?? { host: "127.0.0.1", port: containerPort };
  }

  async checkRuntimeHealth(): Promise<SandboxImageStatus> {
    return { ok: true, warning: null };
  }

  async onControlPlaneShutdown(): Promise<void> {
    // Fake workers live in-process and die with the API already.
  }

  async sweepOrphans(activeExecutionRefs: Set<string>): Promise<void> {
    for (const [ref, entry] of this.runs.entries()) {
      if (!activeExecutionRefs.has(ref)) {
        if (entry.timer) clearTimeout(entry.timer);
        this.runs.delete(ref);
      }
    }
  }

  private async runScriptedWorker(
    req: LaunchRunRequest,
    _executionRef: string,
    entry: FakeRunEntry,
  ): Promise<void> {
    const cb = this.callbacks;
    if (!cb || entry.cancelled) return;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
      });

    try {
      const spec = await cb.getRunSpec(req.runId);
      if (!spec || entry.cancelled) return;

      if (spec.runKind === "PREVIEW") {
        const nowIso = new Date().toISOString();
        const targetPort = spec.config.preview?.expose.port ?? req.publishPort ?? 18080;
        const previewEntries = [
          {
            seq: 0,
            stream: "system" as const,
            line: `[fake-worker] Starting PREVIEW on port ${targetPort}`,
            at: nowIso,
          },
          ...(spec.config.preview?.processes ?? []).map((proc, index) => ({
            seq: index + 1,
            stream: "stdout" as const,
            source: proc.name,
            line: `[fake-service:${proc.name}] listening on port ${targetPort}`,
            at: nowIso,
          })),
        ];
        await cb.onLogs(req.runId, {
          runId: req.runId,
          entries: previewEntries,
        });
        if (entry.cancelled) return;
        const bridgePort = req.publishPort ?? 18080;
        await cb.onPreviewReady?.(req.runId, { targetPort, bridgePort });

        while (!entry.cancelled) {
          await sleep(50);
          if (entry.cancelled) return;
          const ctrl = await cb.getRunControl?.(req.runId).catch(() => null);
          if (ctrl?.controlState === "CANCEL_REQUESTED") {
            entry.state = "EXITED";
            entry.exitCode = 0;
            this.fakePreviewEndpoints.delete(`fake-${req.runId}`);
            await cb.onComplete(req.runId, {
              runId: req.runId,
              status: "CANCELLED",
              exitCode: 0,
              error: null,
              opencodeSessionId: null,
              durationMs: this.stepDelayMs,
              planner: null,
              review: null,
              testSummary: null,
              commandResults: [],
              commitSha: null,
              changedFiles: [],
              artifacts: [],
              usage: null,
            });
            return;
          }
        }
        return;
      }

      const isLlmRun =
        spec.runKind === "PLANNER" ||
        spec.runKind === "DEVELOPER" ||
        spec.runKind === "REVIEWER" ||
        spec.runKind === "TEST_WRITER";
      const isPauseable =
        isLlmRun &&
        (spec.task.description.includes("FAKE_PAUSEABLE") || Boolean(spec.agentPrompt?.includes("FAKE_PAUSEABLE")));

      let seq = 0;
      let chatSeq = 0;
      const emitLine = async (line: string, stream: "stdout" | "system" = "stdout") => {
        await cb.onLogs(req.runId, {
          runId: req.runId,
          entries: [{ seq: seq++, stream, line, at: new Date().toISOString() }],
        });
      };
      const emitChat = async (event: Omit<WorkerChatEventInput, "seq" | "at">) => {
        if (!cb.onChat || !isLlmRun) return;
        await cb.onChat(req.runId, {
          runId: req.runId,
          events: [{ ...event, seq: chatSeq++, at: new Date().toISOString() }],
        }).catch(() => undefined);
      };

      let totalUsage: TokenUsage = {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: null,
        pricingTier: null,
      };
      const sessionId = isLlmRun ? `ses_fake_${spec.runKind.toLowerCase()}_${spec.runId.slice(0, 8)}` : null;

      if (isPauseable) {
        const seenCmds = new Set<string>();
        const scriptedLines = buildFakeLogLines(spec);
        const totalSteps = 14;

        for (let step = 0; step < totalSteps; step += 1) {
          if (entry.cancelled) return;

          if (step < scriptedLines.length) {
            const line = scriptedLines[step]!;
            await emitLine(line);
            if (line.startsWith("Read ")) {
              await emitChat({
                itemKey: "fake-read-1",
                kind: "tool",
                role: "assistant",
                text: line,
                toolName: "read",
                toolStatus: "completed",
                toolInput: { filePath: "src/index.ts", offset: 1, limit: 42 },
                toolOutput: "export const ready = true;",
                durationMs: 18,
              });
            } else if (line.startsWith("Thinking: ")) {
              await emitChat({
                itemKey: "fake-think-1",
                kind: "thinking",
                role: "assistant",
                text: line.slice("Thinking: ".length),
              });
            } else if (line.startsWith("Edit ")) {
              await emitChat({
                itemKey: "fake-edit-1",
                kind: "tool",
                role: "assistant",
                text: line,
                toolName: "edit",
                toolStatus: "completed",
                toolInput: { filePath: "src/index.ts" },
                toolOutput: "+ export const updated = true;",
                durationMs: 45,
              });
            } else if (line.startsWith("$ ")) {
              await emitChat({
                itemKey: "fake-bash-1",
                kind: "tool",
                role: "assistant",
                text: line,
                toolName: "bash",
                toolStatus: "completed",
                toolInput: { command: "pnpm typecheck" },
                toolOutput: "Done in 140ms",
                durationMs: 140,
              });
            }
          } else if (step % 3 === 0) {
            await emitLine(`Edit src/feature.ts (+${step + 1}/-2)`);
            await emitChat({
              itemKey: `fake-edit-${step}`,
              kind: "tool",
              role: "assistant",
              text: `Edit src/feature.ts (+${step + 1}/-2)`,
              toolName: "edit",
              toolStatus: "completed",
              toolInput: { filePath: "src/feature.ts" },
              durationMs: 30,
            });
          }

          if (cb.onProxyUsage) {
            const delta: ProxyUsageDelta = {
              inputTokens: 250,
              outputTokens: 60,
              reasoningTokens: 15,
              cacheReadTokens: 100,
              cacheWriteTokens: 0,
            };
            totalUsage = {
              ...totalUsage,
              inputTokens: totalUsage.inputTokens + delta.inputTokens,
              outputTokens: totalUsage.outputTokens + delta.outputTokens,
              reasoningTokens: totalUsage.reasoningTokens + delta.reasoningTokens,
              cacheReadTokens: totalUsage.cacheReadTokens + delta.cacheReadTokens,
            };
            await cb.onProxyUsage(req.runId, delta).catch(() => undefined);
          }

          // Poll control commands and handle PAUSE / PAUSE_AND_STEER / STEER / RESUME
          const ctrl = await cb.getRunControl?.(req.runId).catch(() => null);
          if (ctrl?.controlState === "CANCEL_REQUESTED" || entry.cancelled) return;

          const pending = (ctrl?.commands ?? []).filter((c) => !seenCmds.has(c.id) && c.status !== "APPLIED");
          let shouldPause = ctrl?.controlState === "PAUSE_REQUESTED";
          const immediateApplyIds: string[] = [];
          const ackPauseIds: string[] = [];

          for (const cmd of pending) {
            seenCmds.add(cmd.id);
            if (cmd.kind === "PAUSE") {
              shouldPause = true;
              ackPauseIds.push(cmd.id);
            } else if (cmd.kind === "PAUSE_AND_STEER" || cmd.kind === "STEER") {
              shouldPause = false;
              immediateApplyIds.push(cmd.id);
              await emitLine(`[control] Applied steer: ${cmd.message ?? ""}`, "system");
              await emitChat({
                kind: "system",
                role: "system",
                text: `Applied ${cmd.delivery ?? "steer"} guidance: ${cmd.message ?? ""}`,
              });
            } else if (cmd.kind === "RESUME") {
              shouldPause = false;
              immediateApplyIds.push(cmd.id);
            }
          }

          if (immediateApplyIds.length > 0) {
            await cb.onRunState?.(req.runId, {
              runId: req.runId,
              state: "RUNNING",
              opencodeSessionId: sessionId,
              ackedCommandIds: [],
              appliedCommandIds: immediateApplyIds,
              usage: totalUsage,
            });
          }

          if (shouldPause) {
            await emitLine("[control] Run paused; waiting for resume…", "system");
            await emitChat({
              kind: "system",
              role: "system",
              text: "Run paused; waiting for resume…",
            });
            await cb.onRunState?.(req.runId, {
              runId: req.runId,
              state: "PAUSED",
              opencodeSessionId: sessionId,
              ackedCommandIds: ackPauseIds,
              appliedCommandIds: [],
              usage: totalUsage,
            });

            while (!entry.cancelled) {
              await sleep(50);
              if (entry.cancelled) return;
              const pCtrl = await cb.getRunControl?.(req.runId).catch(() => null);
              if (pCtrl?.controlState === "CANCEL_REQUESTED") return;

              const resumeCmds = (pCtrl?.commands ?? []).filter(
                (c) => !seenCmds.has(c.id) && (c.kind === "RESUME" || c.kind === "STEER" || c.kind === "PAUSE_AND_STEER"),
              );
              if (resumeCmds.length > 0) {
                const applyIds: string[] = [];
                for (const rc of resumeCmds) {
                  seenCmds.add(rc.id);
                  applyIds.push(rc.id);
                  if ((rc.kind === "STEER" || rc.kind === "PAUSE_AND_STEER") && rc.message) {
                    await emitLine(`[control] Resuming with steer: ${rc.message}`, "system");
                  } else {
                    await emitLine("[control] Resuming run", "system");
                  }
                }
                await cb.onRunState?.(req.runId, {
                  runId: req.runId,
                  state: "RUNNING",
                  opencodeSessionId: sessionId,
                  ackedCommandIds: [],
                  appliedCommandIds: applyIds,
                  usage: totalUsage,
                });
                break;
              }
            }
          }

          await sleep(this.pauseableStepDelayMs);
        }
      } else {
        const nowIso = () => new Date().toISOString();
        const logLines = buildFakeLogLines(spec);
        await cb.onLogs(req.runId, {
          runId: req.runId,
          entries: logLines.map((line, idx) => ({ seq: idx, stream: "stdout", line, at: nowIso() })),
        });
        if (isLlmRun && cb.onChat) {
          await cb.onChat(req.runId, {
            runId: req.runId,
            events: [
              {
                seq: 0,
                itemKey: "fake-read-1",
                kind: "tool",
                role: "assistant",
                text: "Read src/index.ts (lines 1-42)",
                toolName: "read",
                toolStatus: "completed",
                toolInput: { filePath: "src/index.ts", offset: 1, limit: 42 },
                durationMs: 18,
                at: nowIso(),
              },
              {
                seq: 1,
                itemKey: "fake-think-1",
                kind: "thinking",
                role: "assistant",
                text: `Reviewing ${spec.repo.owner}/${spec.repo.repo} (${spec.repo.branchName ?? spec.repo.defaultBranch})`,
                at: nowIso(),
              },
              {
                seq: 2,
                itemKey: "fake-edit-1",
                kind: "tool",
                role: "assistant",
                text: "Edit src/index.ts (+12/-3)",
                toolName: "edit",
                toolStatus: "completed",
                toolInput: { filePath: "src/index.ts" },
                durationMs: 42,
                at: nowIso(),
              },
              {
                seq: 3,
                itemKey: "fake-summary",
                kind: "assistant",
                role: "assistant",
                text: `Completed ${spec.runKind} stage cleanly.`,
                at: nowIso(),
              },
            ],
          }).catch(() => undefined);
        }
        if (isLlmRun) {
          totalUsage = {
            inputTokens: 1200,
            outputTokens: 320,
            reasoningTokens: 40,
            cacheReadTokens: 600,
            cacheWriteTokens: 0,
            costUsd: null,
            pricingTier: null,
          };
          await cb.onProxyUsage?.(req.runId, {
            inputTokens: totalUsage.inputTokens,
            outputTokens: totalUsage.outputTokens,
            reasoningTokens: totalUsage.reasoningTokens,
            cacheReadTokens: totalUsage.cacheReadTokens,
            cacheWriteTokens: totalUsage.cacheWriteTokens,
          }).catch(() => undefined);
        }
      }

      if (entry.cancelled) return;
      if (this.manualStageKeys.has(`${spec.taskId}:${spec.stageId}`)) return;

      if (spec.runKind === "STANDALONE_E2E" && cb.uploadArtifact && spec.e2eOptions) {
        const shouldFail = spec.e2eOptions.grep === "FORCE_FAIL";
        const capture = spec.e2eOptions.capture;
        const prefix = spec.e2eOptions.componentIds.length > 1 ? `${spec.e2eOptions.componentIds[0]}/` : "";
        if (capture.htmlReport) {
          await cb.uploadArtifact({
            orgId: req.orgId,
            runId: spec.runId,
            taskId: spec.taskId,
            projectId: spec.projectId,
            stageId: spec.stageId,
            runScope: "e2e",
            type: "REPORT",
            name: `${prefix}playwright-report/index.html`,
            contentType: "text/html; charset=utf-8",
            body: `<html><body><h1>Fake Playwright Report (${spec.repo.ref ?? spec.repo.defaultBranch})</h1></body></html>`,
          });
        }
        if (capture.video === "on" || (capture.video === "retain-on-failure" && shouldFail)) {
          await cb.uploadArtifact({
            orgId: req.orgId,
            runId: spec.runId,
            taskId: spec.taskId,
            projectId: spec.projectId,
            stageId: spec.stageId,
            runScope: "e2e",
            type: "VIDEO",
            name: `${prefix}test-results/smoke/video.webm`,
            contentType: "video/webm",
            body: Buffer.from("fake-webm-video"),
          });
        }
        if (capture.trace === "on" || (capture.trace === "retain-on-failure" && shouldFail)) {
          await cb.uploadArtifact({
            orgId: req.orgId,
            runId: spec.runId,
            taskId: spec.taskId,
            projectId: spec.projectId,
            stageId: spec.stageId,
            runScope: "e2e",
            type: "TRACE",
            name: `${prefix}test-results/smoke/trace.zip`,
            contentType: "application/zip",
            body: Buffer.from("fake-trace-zip"),
          });
        }
      }

      const payload = this.buildFakeCompletePayload(spec, isLlmRun ? totalUsage : null);
      entry.state = "EXITED";
      entry.exitCode = payload.exitCode ?? 0;
      await cb.onComplete(req.runId, payload);
    } catch (err) {
      console.error(`[fake-execution-plane] run ${req.runId} error:`, err);
      if (!entry.cancelled) {
        entry.state = "EXITED";
        entry.exitCode = 1;
        await cb
          .onComplete(req.runId, {
            runId: req.runId,
            status: "FAILED",
            exitCode: 1,
            error: err instanceof Error ? err.message : String(err),
            opencodeSessionId: null,
            durationMs: this.stepDelayMs,
            planner: null,
            review: null,
            testSummary: null,
            commandResults: [],
            commitSha: null,
            changedFiles: [],
            artifacts: [],
            usage: null,
          })
          .catch(() => undefined);
      }
    }
  }

  private buildFakeCompletePayload(spec: RunSpec, usage: TokenUsage | null = null): WorkerCompletePayload {
    const defaultComp = spec.config.components[0];
    const sampleFile =
      defaultComp && defaultComp.dir !== "." ? `${defaultComp.dir}/src/index.ts` : "src/index.ts";
    const changedFiles = [sampleFile];

    if (spec.runKind === "STANDALONE_E2E") {
      const targetIds = spec.e2eOptions?.componentIds ?? [];
      const shouldFail = spec.e2eOptions?.grep === "FORCE_FAIL";
      const commandResults: WorkerCommandResult[] = targetIds.flatMap((cid) => {
        const comp = spec.config.components.find((c) => c.id === cid);
        return (comp?.verify?.tests ?? []).map((cmd, idx) => ({
          name: cmd.name,
          command: cmd.command,
          componentId: cid,
          exitCode: shouldFail && idx === 0 ? 1 : 0,
          durationMs: 120,
          optional: cmd.optional ?? false,
          passed: !(shouldFail && idx === 0),
          error: shouldFail && idx === 0 ? "Simulated E2E failure (FORCE_FAIL)" : null,
        }));
      });
      return {
        runId: spec.runId,
        status: shouldFail ? "FAILED" : "COMPLETED",
        exitCode: shouldFail ? 1 : 0,
        error: shouldFail ? "Simulated E2E failure (FORCE_FAIL)" : null,
        opencodeSessionId: null,
        durationMs: this.stepDelayMs,
        planner: null,
        review: null,
        testSummary: {
          passed: shouldFail ? 2 : 3 * Math.max(1, targetIds.length),
          failed: shouldFail ? 1 : 0,
          skipped: 0,
          summaryMarkdown: `### Standalone E2E (${targetIds.join(", ")})\n\n${shouldFail ? "2 passed, 1 failed" : `${3 * Math.max(1, targetIds.length)} passed`}`,
          coverageChecked: false,
          generatedSpecPath: null,
        },
        commandResults,
        commitSha: spec.repo.headSha ?? fakeSha(),
        changedFiles: [],
        artifacts: [],
        usage: null,
      };
    }

    switch (spec.stageKind) {
      case "PLANNING": {
        const wantsQuestion =
          (spec.agentPrompt?.includes("ASK_QUESTION") || spec.task.description.includes("ASK_QUESTION")) &&
          !spec.agentPrompt?.includes("Operator Answer:");
        return {
          runId: spec.runId,
          status: "COMPLETED",
          exitCode: 0,
          error: null,
          opencodeSessionId: `ses_fake_planner_${spec.runId.slice(0, 8)}`,
          durationMs: this.stepDelayMs,
          planner: wantsQuestion
            ? {
                plan: null,
                question: {
                  text: "Should we include verification tests for this change?",
                  options: ["Yes, add Playwright coverage", "No, unit tests only"],
                },
              }
            : {
                plan: `1. Implement "${spec.task.title}" in ${sampleFile}.\n2. Run component checks and unit tests.\n3. Verify end-to-end behavior.`,
                question: null,
              },
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage,
        };
      }

      case "DEVELOPMENT": {
        const vcs = this.vcsByProject.get(spec.projectId);
        if (vcs && spec.repo.branchName) {
          vcs.setBranchChangedFiles(spec.repo.branchName, changedFiles);
        }
        const checkResults: WorkerCommandResult[] = spec.config.components.flatMap((c) =>
          [...c.checks, ...c.unitTests].map((cmd) => ({
            name: cmd.name,
            command: cmd.command,
            componentId: c.id,
            exitCode: 0,
            durationMs: 35,
            optional: cmd.optional ?? false,
            passed: true,
            error: null,
          })),
        );
        return {
          runId: spec.runId,
          status: "COMPLETED",
          exitCode: 0,
          error: null,
          opencodeSessionId: `ses_fake_dev_${spec.runId.slice(0, 8)}`,
          durationMs: this.stepDelayMs,
          planner: null,
          review: null,
          testSummary: null,
          commandResults: checkResults,
          commitSha: fakeSha(),
          changedFiles,
          artifacts: [],
          usage,
        };
      }

      case "VERIFY_COMPONENT": {
        if (spec.runKind === "TEST_WRITER") {
          const specFile = "e2e/generated-coverage.spec.ts";
          const vcs = this.vcsByProject.get(spec.projectId);
          if (vcs && spec.repo.branchName) {
            vcs.setBranchChangedFiles(spec.repo.branchName, [...changedFiles, specFile]);
          }
          return {
            runId: spec.runId,
            status: "COMPLETED",
            exitCode: 0,
            error: null,
            opencodeSessionId: `ses_fake_tw_${spec.runId.slice(0, 8)}`,
            durationMs: this.stepDelayMs,
            planner: null,
            review: null,
            testSummary: {
              passed: null,
              failed: null,
              skipped: null,
              summaryMarkdown: `Generated verification spec: \`${specFile}\``,
              coverageChecked: true,
              generatedSpecPath: specFile,
            },
            commandResults: [],
            commitSha: fakeSha(),
            changedFiles: [...changedFiles, specFile],
            artifacts: [],
            usage,
          };
        }

        const comp = spec.config.components.find((c) => c.id === spec.verifyComponentId);
        const testCmds = comp?.verify?.tests ?? [];
        const commandResults: WorkerCommandResult[] = testCmds.map((cmd) => ({
          name: cmd.name,
          command: cmd.command,
          componentId: comp?.id ?? null,
          exitCode: 0,
          durationMs: 120,
          optional: cmd.optional ?? false,
          passed: true,
          error: null,
        }));
        return {
          runId: spec.runId,
          status: "COMPLETED",
          exitCode: 0,
          error: null,
          opencodeSessionId: null,
          durationMs: this.stepDelayMs,
          planner: null,
          review: null,
          testSummary: {
            passed: 4,
            failed: 0,
            skipped: 0,
            summaryMarkdown: `Verification passed for **${comp?.name ?? spec.verifyComponentId ?? "component"}**: 4 passed (0.1s).`,
            coverageChecked: Boolean(comp?.verify?.coverage?.enabled),
            generatedSpecPath: null,
          },
          commandResults,
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        };
      }

      case "COMMAND_GATE": {
        const commandResults: WorkerCommandResult[] = spec.commandGateCommands.map((cmd) => ({
          name: cmd.name,
          command: cmd.command,
          componentId: null,
          exitCode: 0,
          durationMs: 45,
          optional: cmd.optional ?? false,
          passed: true,
          error: null,
        }));
        return {
          runId: spec.runId,
          status: "COMPLETED",
          exitCode: 0,
          error: null,
          opencodeSessionId: null,
          durationMs: this.stepDelayMs,
          planner: null,
          review: null,
          testSummary: {
            passed: commandResults.length,
            failed: 0,
            skipped: 0,
            summaryMarkdown: `Command gate passed (${commandResults.length} command(s)).`,
            coverageChecked: false,
            generatedSpecPath: null,
          },
          commandResults,
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        };
      }

      case "AGENT_REVIEW": {
        const forceReject = spec.task.description.includes("FAKE_REVIEW_REJECT") && spec.stageVisit === 1;
        return {
          runId: spec.runId,
          status: "COMPLETED",
          exitCode: 0,
          error: null,
          opencodeSessionId: `ses_fake_rev_${spec.runId.slice(0, 8)}`,
          durationMs: this.stepDelayMs,
          planner: null,
          review: forceReject
            ? {
                verdict: "REJECT",
                findings: [
                  {
                    severity: "HIGH",
                    message: "Missing null guard on component output",
                    file: sampleFile,
                    line: 12,
                  },
                ],
              }
            : {
                verdict: "PASS",
                findings: [
                  {
                    severity: "INFO",
                    message: `Reviewer ${spec.reviewerId ?? "default"} found no blocking issues.`,
                    file: sampleFile,
                    line: 1,
                  },
                ],
              },
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles,
          artifacts: [],
          usage,
        };
      }

      default:
        return {
          runId: spec.runId,
          status: "FAILED",
          exitCode: 1,
          error: `Unsupported fake worker stage kind ${spec.stageKind}`,
          opencodeSessionId: null,
          durationMs: this.stepDelayMs,
          planner: null,
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        };
    }
  }
}

function buildFakeLogLines(spec: RunSpec): string[] {
  return [
    `[fake-worker] Starting ${spec.runKind} for stage ${spec.stageId} (visit ${spec.stageVisit}, attempt ${spec.attempt})`,
    `Read src/index.ts (lines 1-42)`,
    `Thinking: Reviewing ${spec.repo.owner}/${spec.repo.repo} (${spec.repo.branchName ?? spec.repo.defaultBranch})`,
    `Edit src/index.ts (+12/-3)`,
    `$ pnpm typecheck (140ms)`,
    `[fake-worker] Completed ${spec.runKind} cleanly`,
  ];
}

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  RunKindSchema,
  RunSpecSchema,
  stageNeedsRuntimeEnv,
  type ProjectConfigV3,
  type ReviewerConfig,
  type RunKind,
  type RunSpec,
  type StageConfig,
} from "@sdlc-ai/shared";
import {
  agentRuns,
  events,
  organizations,
  questions,
  tasks,
  testRuns,
  type TaskRow,
  type TestRunRow,
} from "../../db/schema.js";
import { env } from "../../env.js";
import { HttpError, errorMessage } from "../../errors.js";
import { mintRunTokenForStage } from "../../execution/run-tokens.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import { FAKE_VCS_TOKEN, resolveVcsTokenOrFake } from "../../integrations/vcs-token.js";
import { formatPipelineVerificationSummary, type RecordedCheckSummary } from "../pr-report.js";
import {
  acquireTaskLock,
  failTask,
  isActiveRun,
  isUuid,
  nextAgentAttempt,
  nextTestAttempt,
  parseRepoSnapshot,
  parseSnapshotConfig,
} from "../tasks.js";
import { buildWorkerResolvedSecrets } from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** RunSpec assembly and run launch on the execution plane (agent, verify and command runs). */
export class RunLauncher {
  constructor(private readonly ctx: WorkflowContext) {}

  async getRunSpec(runId: string): Promise<RunSpec | null> {
    const cached = this.ctx.state.activeRunSpecs.get(runId);
    if (cached) return cached;
    if (!isUuid(runId)) return null;

    const [agentRun] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1),
    );

    if (agentRun) {
      const orgId = agentRun.orgId;
      const task = await this.ctx.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, orgId), eq(tasks.id, agentRun.taskId)))
            .limit(1)
            .then((r) => r[0]),
        );
      if (!task) return null;
      const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === agentRun.stageId);
      if (!stage) return null;
      const runKind = RunKindSchema.parse(agentRun.agent);
      const prompt = await this.buildPromptForStage(task, config, stage, runKind, agentRun.reviewerId);
      const spec = this.assembleRunSpec({
        runId: agentRun.id,
        runKind,
        task,
        runtime,
        config,
        stage,
        stageVisit: agentRun.stageVisit,
        attempt: agentRun.attempt,
        agentPrompt: prompt,
        reviewerId: agentRun.reviewerId,
        verifyComponentId: agentRun.componentId,
        model: agentRun.model,
      });
      this.ctx.state.runOrgIds.set(runId, orgId);
      if (isActiveRun(agentRun.status)) {
        this.ctx.state.activeRunSpecs.set(runId, spec);
      }
      return spec;
    }

    const [testRun] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx.select().from(testRuns).where(eq(testRuns.id, runId)).limit(1),
    );
    if (!testRun) return null;

    const orgId = testRun.orgId;
    const task = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, testRun.taskId)))
          .limit(1)
          .then((r) => r[0]),
      );
    if (!task) return null;
    const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const stage = config.pipeline.find((s) => s.id === testRun.stageId);
    if (!stage) return null;

    const runKind: RunKind = stage.kind === "COMMAND_GATE" ? "COMMAND_GATE" : "VERIFY";
    const spec = this.assembleRunSpec({
      runId: testRun.id,
      runKind,
      task,
      runtime,
      config,
      stage,
      stageVisit: testRun.stageVisit,
      attempt: testRun.attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: testRun.componentId,
      model: null,
    });
    this.ctx.state.runOrgIds.set(runId, orgId);
    if (isActiveRun(testRun.status)) {
      this.ctx.state.activeRunSpecs.set(runId, spec);
    }
    return spec;
  }

  async launchAgentRun(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    opts: {
      runKind: RunKind;
      model: string;
      reviewerId: string | null;
      componentId: string | null;
      allowedBranch: string | null;
    },
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const runId = randomUUID();
    const prompt = await this.buildPromptForStage(task, config, stage, opts.runKind, opts.reviewerId);

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }
      const attempt = await nextAgentAttempt(fresh.id, opts.runKind, tx);
      await tx.insert(agentRuns).values({
        id: runId,
        orgId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        agent: opts.runKind,
        reviewerId: opts.reviewerId,
        componentId: opts.componentId,
        status: "RUNNING",
        attempt,
        model: opts.model,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!claimed) return;
    const activeTask = claimed.fresh;
    const attempt = claimed.attempt;

    const spec = this.assembleRunSpec({
      runId,
      runKind: opts.runKind,
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: prompt,
      reviewerId: opts.reviewerId,
      verifyComponentId: opts.componentId,
      model: opts.model,
    });
    this.ctx.state.activeRunSpecs.set(runId, spec);
    this.ctx.state.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: stage.kind,
        runKind: opts.runKind,
        allowedBranch: activeTask.branchName ?? opts.allowedBranch,
      },
      this.ctx.deps.runTokenSecret,
    );

    await this.ctx.deps.bus.emit(
      activeTask.id,
      "AGENT_RUN_STARTED",
      {
        agentRunId: runId,
        stageId: stage.id,
        stageVisit: activeTask.stageVisit,
        agent: opts.runKind,
        reviewerId: opts.reviewerId,
        componentId: opts.componentId,
        attempt,
        model: opts.model,
      },
      scope,
    );

    await this.launchExecution(runId, "agent", activeTask, runtime, config, stage, spec, runToken);
  }

  async launchVerifyRun(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" }>,
    generatedSpecPath: string | null,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const comp = config.components.find((c) => c.id === stage.componentId);
    const commandSummary = comp?.verify?.tests.map((t) => t.command).join(" && ") ?? "";
    const runId = randomUUID();

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }
      const attempt = await nextTestAttempt(fresh.id, tx);
      await tx.insert(testRuns).values({
        id: runId,
        orgId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        componentId: stage.componentId,
        command: commandSummary,
        status: "RUNNING",
        attempt,
        coverageChecked: Boolean(comp?.verify?.coverage?.enabled),
        generatedSpecPath,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!claimed) return;
    const activeTask = claimed.fresh;
    const attempt = claimed.attempt;
    const headSha = await this.loadLatestDevCommitSha(orgId, activeTask.id);

    const spec = this.assembleRunSpec({
      runId,
      runKind: "VERIFY",
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: stage.componentId,
      model: null,
      headSha,
    });
    this.ctx.state.activeRunSpecs.set(runId, spec);
    this.ctx.state.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: "VERIFY_COMPONENT",
        runKind: "VERIFY",
        allowedBranch: activeTask.branchName,
      },
      this.ctx.deps.runTokenSecret,
    );

    await this.ctx.deps.bus.emit(
      activeTask.id,
      "VERIFY_STARTED",
      { testRunId: runId, stageId: stage.id, componentId: stage.componentId, attempt },
      scope,
    );

    await this.launchExecution(runId, "test", activeTask, runtime, config, stage, spec, runToken);
  }

  async launchExecution(
    runId: string,
    kind: "agent" | "test",
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: StageConfig,
    spec: RunSpec,
    runToken: string,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    this.ctx.state.inFlightLaunches.add(runId);
    try {
      const runSpecUrl = `${this.ctx.deps.workerControlPlaneUrl}/internal/runs/${runId}/spec`;
      if (this.ctx.sandboxManager.isEnabled()) {
        const sandbox = await this.ctx.sandboxManager.ensureSandbox(task, runtime, config, spec.repo.headSha ?? null);
        const updatedRows = await orgDb.query((tx) =>
          kind === "agent"
            ? tx
                .update(agentRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: agentRuns.id })
            : tx
                .update(testRuns)
                .set({ executionRef: sandbox.executionRef, sandboxId: sandbox.id })
                .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: testRuns.id }),
        );

        if (updatedRows.length === 0) {
          await this.ctx.sandboxManager.onRunCompleted(sandbox.id, runId).catch(() => undefined);
          return;
        }

        await this.ctx.sandboxManager.dispatchRun(sandbox, { runId, runSpecUrl, runToken });
        return;
      }

      const [orgRow] = await this.ctx.deps.dbScope.system().query((tx) =>
        tx
          .select({ efsAccessPointId: organizations.efsAccessPointId })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1),
      );

      const handle = await this.ctx.deps.executionPlane.launch({
        runId,
        orgId,
        taskId: task.id,
        projectId: task.projectId,
        projectSlug: runtime.project.slug,
        stageId: stage.id,
        stageKind: stage.kind,
        image: config.runtime.image?.trim() || runtime.sandboxImage || env.SANDBOX_IMAGE,
        resources: config.runtime.resources,
        sidecars: stageNeedsRuntimeEnv(stage.kind) ? config.runtime.sidecars : [],
        env: config.runtime.env,
        resolvedSecrets: spec.resolvedSecrets,
        runSpecUrl,
        runToken,
        ...(orgRow?.efsAccessPointId ? { efsAccessPointId: orgRow.efsAccessPointId } : {}),
      });

      const updatedRows = await orgDb.query((tx) =>
        kind === "agent"
          ? tx
              .update(agentRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: agentRuns.id })
          : tx
              .update(testRuns)
              .set({ executionRef: handle.executionRef })
              .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
              .returning({ id: testRuns.id }),
      );

      if (updatedRows.length === 0) {
        // Run was cancelled or settled while launch() was in flight; clean up container.
        await this.ctx.deps.executionPlane.stop(handle.executionRef).catch(() => undefined);
      }
    } catch (err) {
      const msg = errorMessage(err);
      const now = new Date();
      const updatedRows = await orgDb.query(async (tx) => {
        const rows =
          kind === "agent"
            ? await tx
                .update(agentRuns)
                .set({ status: "FAILED", error: msg, completedAt: now })
                .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: agentRuns.id })
            : await tx
                .update(testRuns)
                .set({ status: "FAILED", error: msg, completedAt: now })
                .where(and(eq(testRuns.id, runId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
                .returning({ id: testRuns.id });
        if (rows.length > 0) {
          await failTask(task.id, `Failed to launch execution: ${msg}`, tx, this.ctx.deps.bus, {
            stageId: stage.id,
            stageVisit: task.stageVisit,
          });
        }
        return rows;
      });
      this.ctx.state.activeRunSpecs.delete(runId);
      this.ctx.state.runOrgIds.delete(runId);
      void updatedRows;
    } finally {
      this.ctx.state.inFlightLaunches.delete(runId);
    }
  }

  private async loadLatestDevCommitSha(orgId: string, taskId: string): Promise<string | undefined> {
    const devEvents = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
        .orderBy(desc(events.createdAt)),
    );

    for (const evt of devEvents) {
      const payload = evt.payload;
      if (payload.agent !== "DEVELOPER") continue;
      if (typeof payload.commitSha === "string" && /^[0-9a-f]{40}$/i.test(payload.commitSha)) {
        return payload.commitSha;
      }
      break;
    }
    return undefined;
  }

  assembleRunSpec(input: {
    runId: string;
    runKind: RunKind;
    task: TaskRow;
    runtime: ProjectRuntime;
    config: ProjectConfigV3;
    stage: StageConfig;
    stageVisit: number;
    attempt: number;
    agentPrompt: string | null;
    reviewerId: string | null;
    verifyComponentId: string | null;
    model: string | null;
    headSha?: string;
  }): RunSpec {
    const base = this.ctx.deps.workerControlPlaneUrl;
    const { owner, repo, defaultBranch } = input.runtime.project;

    return RunSpecSchema.parse({
      runId: input.runId,
      runKind: input.runKind,
      taskId: input.task.id,
      projectId: input.task.projectId,
      stageId: input.stage.id,
      stageKind: input.stage.kind,
      stageVisit: input.stageVisit,
      attempt: input.attempt,
      repo: {
        owner,
        repo,
        defaultBranch,
        branchName: input.task.branchName,
        ...(input.headSha ? { headSha: input.headSha } : {}),
      },
      task: {
        title: input.task.title,
        description: input.task.description,
        plan: input.task.plan,
        pendingFeedback: input.task.pendingFeedback,
        pullRequestNumber: input.task.pullRequestNumber,
        pullRequestUrl: input.task.pullRequestUrl,
      },
      config: input.config,
      gitProxyUrl: `${base}/internal/proxy/git/${input.task.projectId}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      mcpProxyUrl: `${base}/internal/proxy/mcp`,
      artifactUploadUrl: `${base}/internal/runs/${input.runId}/artifacts`,
      logUrl: `${base}/internal/runs/${input.runId}/logs`,
      chatUrl: `${base}/internal/runs/${input.runId}/chat`,
      completeUrl: `${base}/internal/runs/${input.runId}/complete`,
      controlUrl: `${base}/internal/runs/${input.runId}/control`,
      stateUrl: `${base}/internal/runs/${input.runId}/state`,
      agentPrompt: input.agentPrompt,
      resolvedSecrets: buildWorkerResolvedSecrets(input.config, input.stage, input.runtime.secrets, input.runKind),
      componentIds: input.config.components.map((c) => c.id),
      commandGateCommands: input.stage.kind === "COMMAND_GATE" ? input.stage.commands : [],
      verifyComponentId: input.verifyComponentId,
      reviewerId: input.reviewerId,
      model: input.model,
    });
  }

  async buildPromptForStage(
    task: TaskRow,
    config: ProjectConfigV3,
    stage: StageConfig,
    runKind: RunKind,
    reviewerId: string | null,
  ): Promise<string | null> {
    if (runKind === "PLANNER") {
      const answeredQs = await this.ctx.deps.dbScope.forOrg(task.orgId).query((tx) =>
        tx
          .select()
          .from(questions)
          .where(and(eq(questions.taskId, task.id), eq(questions.status, "ANSWERED")))
          .orderBy(asc(questions.createdAt)),
      );

      const sections = [`# Task: ${task.title}`, task.description || "(No description)"];
      if (answeredQs.length > 0) {
        sections.push("## Operator Clarifications");
        for (const q of answeredQs) {
          sections.push(`- Question: ${q.text}\n  Operator Answer: ${q.answer ?? ""}`);
        }
      }
      if (task.pendingFeedback) {
        sections.push(`## Operator Feedback\n${task.pendingFeedback}`);
      }
      return sections.join("\n\n");
    }

    if (runKind === "DEVELOPER") {
      const sections = [`# Task: ${task.title}`, task.description || "(No description)"];
      if (task.plan) sections.push(`## Approved Plan\n${task.plan}`);
      if (task.pendingFeedback) sections.push(`## Requested Changes / Failure Feedback\n${task.pendingFeedback}`);
      return sections.join("\n\n");
    }

    if (runKind === "TEST_WRITER") {
      const compId = stage.kind === "VERIFY_COMPONENT" ? stage.componentId : "";
      const sections = [
        `# Write Verification Test for: ${task.title}`,
        task.description || "(No description)",
        `Target component: ${compId}`,
      ];
      if (task.plan) sections.push(`## Plan\n${task.plan}`);
      return sections.join("\n\n");
    }

    if (runKind === "REVIEWER") {
      const reviewer: ReviewerConfig | undefined = config.reviewers.find((r) => r.id === reviewerId);
      const sections = [
        `# Review Task: ${task.title}`,
        task.description || "(No description)",
        reviewer ? `Reviewer: ${reviewer.name} (${reviewer.id})` : `Reviewer: ${reviewerId ?? "reviewer"}`,
      ];
      if (task.plan) sections.push(`## Plan\n${task.plan}`);
      const verificationSummary = await this.loadPipelineVerificationSummary(task.orgId, task.id);
      if (verificationSummary) sections.push(verificationSummary);
      return sections.join("\n\n");
    }

    return null;
  }

  private async loadPipelineVerificationSummary(orgId: string, taskId: string): Promise<string | null> {
    const { devEvents, allTestRuns } = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [evts, tests] = await Promise.all([
        tx
          .select()
          .from(events)
          .where(and(eq(events.taskId, taskId), eq(events.type, "AGENT_RUN_COMPLETED")))
          .orderBy(desc(events.createdAt)),
        tx
          .select()
          .from(testRuns)
          .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["COMPLETED", "FAILED"])))
          .orderBy(desc(testRuns.createdAt)),
      ]);
      return { devEvents: evts, allTestRuns: tests };
    });

    let devChecks: RecordedCheckSummary[] = [];
    for (const evt of devEvents) {
      const payload = evt.payload;
      if (payload.agent !== "DEVELOPER" || !Array.isArray(payload.commandResults)) continue;
      devChecks = payload.commandResults.flatMap((item): RecordedCheckSummary[] => {
        if (typeof item !== "object" || item === null) return [];
        const rec = item as Record<string, unknown>;
        if (typeof rec.command !== "string" || typeof rec.passed !== "boolean" || typeof rec.exitCode !== "number") {
          return [];
        }
        return [
          {
            name: typeof rec.name === "string" ? rec.name : rec.command,
            command: rec.command,
            passed: rec.passed,
            exitCode: rec.exitCode,
            durationMs: typeof rec.durationMs === "number" ? rec.durationMs : null,
            optional: typeof rec.optional === "boolean" ? rec.optional : false,
          },
        ];
      });
      break;
    }

    const latestByKey = new Map<string, TestRunRow>();
    for (const run of allTestRuns) {
      const key = `${run.stageId}:${run.componentId ?? ""}`;
      if (!latestByKey.has(key)) {
        latestByKey.set(key, run);
      }
    }

    return formatPipelineVerificationSummary(devChecks, [...latestByKey.values()]);
  }

  async resolveChangedFiles(task: TaskRow, runtime: ProjectRuntime): Promise<string[] | null> {
    const token = await resolveVcsTokenOrFake(runtime, `task ${task.id}`);
    if (!token) return null;

    if (task.pullRequestNumber) {
      const files = await runtime.vcs
        .getPullRequestFiles(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            pullNumber: task.pullRequestNumber,
          },
          token,
        )
        .catch(() => null);
      if (files && files.length > 0) return files;
    }

    if (task.branchName) {
      const files = await runtime.vcs
        .listChangedFilesOnBranch(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            base: runtime.primaryRepo.defaultBranch,
            head: task.branchName,
          },
          token,
        )
        .catch(() => null);
      if (files && files.length > 0) return files;
    }

    return null;
  }

  async requireVcsToken(runtime: ProjectRuntime): Promise<string> {
    const token = await runtime.resolveVcsToken();
    if (token && token.trim().length > 0) return token;
    if (runtime.vcsIsFake) return FAKE_VCS_TOKEN;
    throw new HttpError(
      422,
      `Missing GitHub App installation for ${runtime.primaryRepo.owner}/${runtime.primaryRepo.repo}. Connect one in Project Settings.`,
    );
  }

  /**
   * Repository a Task's PR and merge operations target. The repo set frozen on the Task at Start
   * wins over the live project, so editing the project cannot redirect an in-flight Task's PR number
   * to another repository. Tasks started before snapshots existed use the live primary repository.
   */
  repoForTask(
    task: Pick<TaskRow, "repoSnapshot">,
    runtime: ProjectRuntime,
  ): { owner: string; repo: string; defaultBranch: string } {
    const snapshot = parseRepoSnapshot(task.repoSnapshot);
    const entry = snapshot?.find((r) => r.key === runtime.primaryRepo.key) ?? snapshot?.[0];
    if (entry) return { owner: entry.owner, repo: entry.repo, defaultBranch: entry.defaultBranch };
    return {
      owner: runtime.primaryRepo.owner,
      repo: runtime.primaryRepo.repo,
      defaultBranch: runtime.primaryRepo.defaultBranch,
    };
  }
}

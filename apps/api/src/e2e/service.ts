import { EventEmitter } from "node:events";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  extractSecretRefs,
  MAX_CONCURRENT_E2E_RUNS_ERROR_CODE,
  redactSecrets,
  RunSpecSchema,
  topologicalSortComponents,
  type E2eLogLine,
  type E2eRunArtifactDto,
  type E2eRunDetailDto,
  type E2eRunSummaryDto,
  type E2eTriggerSource,
  type ProjectConfigV3,
  type RunSpec,
  type StartE2eRunInput,
  type VerifyCaptureConfig,
  type WorkerCompletePayload,
  type WorkerControlResponse,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import { isPlaywrightReportAttachment, TenantArtifactStore } from "../artifacts/store.js";
import {
  e2eRunArtifacts,
  e2eRuns,
  organizations,
  projects,
  type E2eRunArtifactRow,
  type E2eRunRow,
} from "../db/schema.js";
import { env } from "../env.js";
import { errorMessage, HttpError } from "../errors.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import type { Deps } from "../pipeline/deps.js";
import { renderStandaloneE2eComment } from "../pipeline/pr-report.js";
import type { ProjectRuntime } from "../integrations/project-registry.js";
import { resolveVcsTokenOrFake } from "../integrations/vcs-token.js";
import { isUuid, parseSnapshotConfig, requireProject } from "../pipeline/tasks.js";
import {
  extractProviderSecretNames,
  FORBIDDEN_WORKER_SECRET_NAMES,
} from "../pipeline/workflow.js";
import type { RecordArtifactInput } from "../routes/internal.js";

const E2E_START_LOCK_KEY = 424_244;
const MAX_BUFFERED_LOG_LINES = 10_000;
const MAX_BUFFERED_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_CAPTURE: VerifyCaptureConfig = {
  video: "retain-on-failure",
  trace: "retain-on-failure",
  htmlReport: true,
};

function isTerminalRunStatus(status: E2eRunRow["status"]): boolean {
  return status === "COMPLETED" || status === "FAILED" || status === "TIMED_OUT" || status === "CANCELLED";
}

function resolveDependencyClosure(config: ProjectConfigV3, componentIds: readonly string[]): string[] {
  const byId = new Map(config.components.map((c) => [c.id, c]));
  const needed = new Set<string>();
  const queue = [...componentIds];
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || needed.has(id)) continue;
    const comp = byId.get(id);
    if (!comp) continue;
    needed.add(id);
    if (comp.verify?.setupComponents) {
      for (const s of comp.verify.setupComponents) queue.push(s);
    }
    if (comp.verify?.includeDependencySetup !== false) {
      for (const d of comp.dependsOn) queue.push(d);
    }
  }
  return [...needed];
}

export function buildE2eResolvedSecrets(
  config: ProjectConfigV3,
  targetComponentIds: readonly string[],
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);

  const neededIds = new Set(resolveDependencyClosure(config, targetComponentIds));
  const targetSet = new Set(targetComponentIds);

  for (const comp of config.components) {
    if (!neededIds.has(comp.id)) continue;
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
    if (targetSet.has(comp.id) && comp.verify) {
      for (const name of extractSecretRefs(comp.verify)) refs.add(name);
    }
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}

export function toE2eArtifactDto(row: E2eRunArtifactRow): E2eRunArtifactDto {
  return {
    id: row.id,
    e2eRunId: row.e2eRunId,
    componentId: row.componentId,
    type: row.type,
    name: row.name,
    storageKey: row.storageKey,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

function findHtmlReportUrl(
  runId: string,
  artifacts: readonly E2eRunArtifactRow[],
  controlPlanePublicUrl: string,
): string | null {
  const report = artifacts.find(
    (a) => a.type === "REPORT" && /(?:^|\/)playwright-report\/index\.html$/i.test(a.name),
  );
  if (!report) return null;
  const idx = report.name.lastIndexOf("playwright-report/");
  const prefix = idx > 0 ? report.name.slice(0, idx) : "";
  return `${controlPlanePublicUrl}/api/e2e-runs/${runId}/report/${prefix}playwright-report/index.html`;
}

export interface EphemeralE2EServiceOptions {
  maxConcurrentRuns?: number;
  controlPlanePublicUrl?: string;
  reconcileGraceMs?: number;
}

interface BufferedLogs {
  orgId: string;
  projectId: string;
  bytes: number;
  lines: E2eLogLine[];
  nextSeq: number;
}

export type E2eLogEvent =
  | { kind: "line"; line: E2eLogLine }
  | { kind: "done"; status: E2eRunRow["status"] };

export class EphemeralE2EService {
  readonly deps: Deps;
  readonly controlPlanePublicUrl: string;
  private readonly maxConcurrentRuns: number;
  private readonly reconcileGraceMs: number;
  private readonly activeRunSpecs = new Map<string, RunSpec>();
  private readonly runMeta = new Map<string, { orgId: string; projectId: string; componentIds: string[] }>();
  private readonly cancelledRuns = new Set<string>();
  private readonly logBuffers = new Map<string, BufferedLogs>();
  private readonly logEmitter = new EventEmitter();
  private readonly missingOrExitedSince = new Map<string, number>();

  constructor(deps: Deps, options: EphemeralE2EServiceOptions = {}) {
    this.deps = deps;
    this.logEmitter.setMaxListeners(0);
    this.controlPlanePublicUrl = (options.controlPlanePublicUrl ?? env.CONTROL_PLANE_URL).replace(/\/+$/, "");
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? env.MAX_CONCURRENT_E2E_RUNS;
    this.reconcileGraceMs =
      options.reconcileGraceMs ?? deps.executionPlane.capabilities.reconcileGraceMs ?? 15_000;
  }

  private toSummaryDto(
    row: E2eRunRow,
    artifacts: readonly E2eRunArtifactRow[],
    projectSlug?: string,
  ): E2eRunSummaryDto {
    return {
      id: row.id,
      orgId: row.orgId,
      projectId: row.projectId,
      ...(projectSlug ? { projectSlug } : {}),
      triggerSource: row.triggerSource,
      ref: row.ref,
      commitSha: row.commitSha,
      pullRequestNumber: row.pullRequestNumber,
      componentIds: row.componentIds,
      capture: row.capture,
      grep: row.grep,
      specPaths: row.specPaths,
      postPrComment: row.postPrComment,
      status: row.status,
      executionRef: row.executionRef,
      exitCode: row.exitCode,
      passed: row.passed,
      failed: row.failed,
      skipped: row.skipped,
      durationMs: row.durationMs,
      summaryMarkdown: row.summaryMarkdown,
      error: row.error,
      timeoutSec: row.timeoutSec,
      reportUrl: findHtmlReportUrl(row.id, artifacts, this.controlPlanePublicUrl),
      uiUrl: `${this.controlPlanePublicUrl}/e2e-runs/${row.id}`,
      startedAt: row.startedAt ? row.startedAt.toISOString() : null,
      completedAt: row.completedAt ? row.completedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toDetailDto(
    row: E2eRunRow,
    artifacts: readonly E2eRunArtifactRow[],
    projectSlug?: string,
  ): E2eRunDetailDto {
    return {
      ...this.toSummaryDto(row, artifacts, projectSlug),
      commandResults: row.commandResults ?? [],
      artifacts: artifacts.map(toE2eArtifactDto),
    };
  }

  async isE2eRun(runId: string): Promise<boolean> {
    if (this.activeRunSpecs.has(runId) || this.runMeta.has(runId)) return true;
    if (!isUuid(runId)) return false;
    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select({ id: e2eRuns.id }).from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    return Boolean(row);
  }

  /** Drops every per-run in-memory entry that is only needed while the run is active. */
  private releaseRunState(runId: string): void {
    this.activeRunSpecs.delete(runId);
    this.runMeta.delete(runId);
    this.missingOrExitedSince.delete(runId);
  }

  private buildRunSpec(
    run: Pick<
      E2eRunRow,
      "id" | "ref" | "commitSha" | "pullRequestNumber" | "componentIds" | "capture" | "grep" | "specPaths" | "timeoutSec"
    >,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
  ): RunSpec {
    const base = this.deps.workerControlPlaneUrl;
    const owner = runtime.primaryRepo.owner;
    const repo = runtime.primaryRepo.repo;
    return RunSpecSchema.parse({
      runId: run.id,
      runKind: "STANDALONE_E2E",
      taskId: run.id,
      projectId: runtime.project.id,
      stageId: "standalone-e2e",
      stageKind: "VERIFY_COMPONENT",
      stageVisit: 1,
      attempt: 1,
      repo: {
        owner,
        repo,
        defaultBranch: runtime.primaryRepo.defaultBranch,
        branchName: null,
        ref: run.ref,
        ...(run.commitSha ? { headSha: run.commitSha } : {}),
      },
      task: {
        title: `Standalone E2E (${run.ref})`,
        description: `Components: ${run.componentIds.join(", ")}`,
        pullRequestNumber: run.pullRequestNumber,
      },
      config,
      gitProxyUrl: `${base}/internal/proxy/git/${runtime.project.id}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
      llmProxyUrl: `${base}/internal/proxy/llm`,
      artifactUploadUrl: `${base}/internal/runs/${run.id}/artifacts`,
      logUrl: `${base}/internal/runs/${run.id}/logs`,
      completeUrl: `${base}/internal/runs/${run.id}/complete`,
      controlUrl: `${base}/internal/runs/${run.id}/control`,
      stateUrl: `${base}/internal/runs/${run.id}/state`,
      agentPrompt: null,
      resolvedSecrets: buildE2eResolvedSecrets(config, run.componentIds, runtime.secrets),
      componentIds: run.componentIds,
      commandGateCommands: [],
      verifyComponentId: null,
      e2eOptions: {
        componentIds: run.componentIds,
        capture: run.capture,
        grep: run.grep,
        specPaths: run.specPaths,
      },
      reviewerId: null,
      model: null,
      timeoutSec: run.timeoutSec,
    });
  }

  /**
   * Returns the spec for an active run. The in-memory copy is lost on an API restart, so for a run
   * that is still QUEUED/RUNNING the spec is rebuilt from its `e2e_runs` row (which stores the config
   * snapshot and every launch option) plus the project's current repo and secrets.
   */
  async getRunSpec(runId: string): Promise<RunSpec | null> {
    const cached = this.activeRunSpecs.get(runId);
    if (cached) return cached;
    if (!isUuid(runId)) return null;

    const [row] = await this.deps.dbScope.system().query((tx) =>
      tx.select().from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    if (!row || isTerminalRunStatus(row.status)) return null;

    const config = parseSnapshotConfig(row.configSnapshot);
    if (!config) return null;
    const runtime = await this.deps.registry.forProject(row.orgId, row.projectId).catch(() => null);
    if (!runtime) return null;

    let spec: RunSpec;
    try {
      spec = this.buildRunSpec(row, runtime, config);
    } catch (err) {
      console.warn(`[e2e] failed to rebuild run spec for ${runId}:`, err);
      return null;
    }
    // Another terminal path may have run while this was being rebuilt; do not resurrect its state.
    const [current] = await this.deps.dbScope.system().query((tx) =>
      tx.select({ status: e2eRuns.status }).from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1),
    );
    if (!current || isTerminalRunStatus(current.status)) return null;
    this.activeRunSpecs.set(runId, spec);
    return spec;
  }

  async getControl(runId: string): Promise<WorkerControlResponse | null> {
    if (!(await this.isE2eRun(runId))) return null;
    if (this.cancelledRuns.has(runId)) {
      return { controlState: "CANCEL_REQUESTED", commands: [] };
    }
    return { controlState: "RUNNING", commands: [] };
  }

  async getSecretsForRun(orgId: string, projectId: string, runId: string): Promise<readonly string[]> {
    const spec = this.activeRunSpecs.get(runId);
    if (spec) {
      return Object.values(spec.resolvedSecrets);
    }
    const runtime = await this.deps.registry.forProject(orgId, projectId).catch(() => null);
    if (!runtime) return [];
    return Object.values(runtime.secrets);
  }

  async startRun(
    orgId: string,
    projectIdOrSlug: string,
    input: StartE2eRunInput,
    triggerSource: E2eTriggerSource = "api",
  ): Promise<E2eRunDetailDto> {
    const runtime = await this.deps.registry.forProject(orgId, projectIdOrSlug);
    if (runtime.project.archivedAt !== null) {
      throw new HttpError(409, "Archived projects cannot run standalone E2E suites");
    }

    const config = runtime.config;
    const sortedComponents = topologicalSortComponents(config.components);
    const compById = new Map(sortedComponents.map((c) => [c.id, c]));

    let targetComponentIds: string[];
    const requestedIds = [
      ...(input.componentId ? [input.componentId] : []),
      ...(input.componentIds ?? []),
    ];
    if (requestedIds.length > 0) {
      const seen = new Set<string>();
      targetComponentIds = [];
      for (const id of requestedIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const comp = compById.get(id);
        if (!comp) {
          throw new HttpError(400, `Unknown component "${id}" in project "${runtime.project.slug}"`);
        }
        if (!comp.verify) {
          throw new HttpError(400, `Component "${id}" does not define a verify configuration`);
        }
        targetComponentIds.push(id);
      }
    } else {
      targetComponentIds = sortedComponents.filter((c) => Boolean(c.verify)).map((c) => c.id);
      if (targetComponentIds.length === 0) {
        throw new HttpError(
          400,
          `Project "${runtime.project.slug}" has no components with a verify configuration`,
        );
      }
    }

    const firstVerifyCapture = compById.get(targetComponentIds[0]!)?.verify?.capture;
    const capture: VerifyCaptureConfig = {
      video: input.capture?.video ?? firstVerifyCapture?.video ?? DEFAULT_CAPTURE.video,
      trace: input.capture?.trace ?? firstVerifyCapture?.trace ?? DEFAULT_CAPTURE.trace,
      htmlReport: input.capture?.htmlReport ?? firstVerifyCapture?.htmlReport ?? DEFAULT_CAPTURE.htmlReport,
    };

    const pullRequestNumber = input.pullRequestNumber ?? null;
    let ref = input.ref?.trim() || "";
    let commitSha = input.commitSha?.trim() || null;

    if (!ref && pullRequestNumber !== null) {
      const token = await resolveVcsTokenOrFake(runtime, "E2E run setup");
      if (token) {
        const pr = await runtime.vcs
          .getPullRequest(
            { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, pullNumber: pullRequestNumber },
            token,
          )
          .catch(() => null);
        if (pr?.head) {
          ref = pr.head;
        }
      }
      if (!ref) {
        ref = `refs/pull/${pullRequestNumber}/head`;
      }
    }

    if (!ref) {
      ref = runtime.primaryRepo.defaultBranch;
    }

    if (!commitSha && !ref.startsWith("refs/")) {
      if (/^[0-9a-f]{40}$/i.test(ref)) {
        commitSha = ref;
      } else {
        const token = await resolveVcsTokenOrFake(runtime, "E2E run setup");
        if (token) {
          commitSha = await runtime.vcs
            .getBranchHeadSha(
              { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, branch: ref },
              token,
            )
            .catch(() => null);
        }
      }
    }

    const grep = input.grep?.trim() || null;
    const specPaths = input.specPaths ?? [];
    const postPrComment = input.postPrComment ?? false;
    const timeoutSec = input.timeoutSec ?? 1800;

    const txResult = await this.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${E2E_START_LOCK_KEY})`);
      const activeRows = await tx
        .select({ id: e2eRuns.id })
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), inArray(e2eRuns.status, ["QUEUED", "RUNNING"])));
      if (activeRows.length >= this.maxConcurrentRuns) {
        throw new HttpError(
          429,
          `Organization already has ${activeRows.length} active standalone E2E run(s) (limit ${this.maxConcurrentRuns}).`,
          MAX_CONCURRENT_E2E_RUNS_ERROR_CODE,
        );
      }

      const [orgRow] = await tx
        .select({ efsAccessPointId: organizations.efsAccessPointId })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);

      const now = new Date();
      const [inserted] = await tx
        .insert(e2eRuns)
        .values({
          orgId,
          projectId: runtime.project.id,
          triggerSource,
          ref,
          commitSha,
          pullRequestNumber,
          componentIds: targetComponentIds,
          capture,
          grep,
          specPaths,
          postPrComment,
          status: "QUEUED",
          configHash: runtime.project.configHash,
          configSnapshot: config,
          timeoutSec,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) {
        throw new HttpError(500, "Failed to insert e2e_runs row");
      }

      return { row: inserted, efsAccessPointId: orgRow?.efsAccessPointId ?? undefined };
    });

    const created = txResult.row;
    const base = this.deps.workerControlPlaneUrl;

    const spec = this.buildRunSpec(created, runtime, config);

    this.activeRunSpecs.set(created.id, spec);
    this.runMeta.set(created.id, {
      orgId,
      projectId: runtime.project.id,
      componentIds: targetComponentIds,
    });

    const runToken = mintRunTokenForStage(
      {
        orgId,
        runId: created.id,
        taskId: created.id,
        projectId: runtime.project.id,
        stageId: "standalone-e2e",
        stageKind: "VERIFY_COMPONENT",
        runKind: "STANDALONE_E2E",
        runScope: "e2e",
        allowedBranch: null,
        ttlSec: Math.max(3600, timeoutSec + 600),
      },
      this.deps.runTokenSecret,
    );

    try {
      const handle = await this.deps.executionPlane.launch({
        orgId,
        ...(txResult.efsAccessPointId ? { efsAccessPointId: txResult.efsAccessPointId } : {}),
        runId: created.id,
        taskId: created.id,
        projectId: runtime.project.id,
        projectSlug: runtime.project.slug,
        stageId: "standalone-e2e",
        stageKind: "VERIFY_COMPONENT",
        image: config.runtime.image,
        resources: config.runtime.resources,
        sidecars: config.runtime.sidecars,
        env: config.runtime.env,
        resolvedSecrets: spec.resolvedSecrets,
        runSpecUrl: `${base}/internal/runs/${created.id}/spec`,
        runToken,
      });

      const now = new Date();
      const [updated] = await this.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: "RUNNING",
            executionRef: handle.executionRef,
            startedAt: now,
            updatedAt: now,
          })
          .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, created.id), eq(e2eRuns.status, "QUEUED")))
          .returning(),
      );

      if (!updated) {
        // The run reached a terminal state while launch() was in flight (cancelled, or a fast worker
        // already completed). Keep that state, and make sure the execution is not left running.
        await this.deps.executionPlane.stop(handle.executionRef).catch(() => undefined);
        this.releaseRunState(created.id);
        return this.getRun(orgId, created.id);
      }

      return this.toDetailDto(updated, [], runtime.project.slug);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.releaseRunState(created.id);
      await this.deps.dbScope
        .forOrg(orgId)
        .query((tx) =>
          tx
            .update(e2eRuns)
            .set({
              status: "FAILED",
              error: `Failed to launch E2E sandbox: ${msg}`,
              completedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(e2eRuns.orgId, orgId),
                eq(e2eRuns.id, created.id),
                inArray(e2eRuns.status, ["QUEUED", "RUNNING"]),
              ),
            ),
        )
        .catch(() => undefined);
      throw err;
    }
  }

  async onLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    let meta = this.runMeta.get(runId);
    if (!meta) {
      if (!isUuid(runId)) return;
      const [row] = await this.deps.dbScope.system().query((tx) =>
        tx
          .select({
            orgId: e2eRuns.orgId,
            projectId: e2eRuns.projectId,
            componentIds: e2eRuns.componentIds,
            status: e2eRuns.status,
          })
          .from(e2eRuns)
          .where(eq(e2eRuns.id, runId))
          .limit(1),
      );
      // Logs arriving after the run settled are dropped: its output is already flushed and its
      // in-memory state released, and re-creating that state here would leak it forever.
      if (!row || isTerminalRunStatus(row.status)) return;
      meta = { orgId: row.orgId, projectId: row.projectId, componentIds: row.componentIds };
      this.runMeta.set(runId, meta);
    }

    const secretValues = await this.getSecretsForRun(meta.orgId, meta.projectId, runId);
    let buf = this.logBuffers.get(runId);
    if (!buf) {
      buf = { orgId: meta.orgId, projectId: meta.projectId, bytes: 0, lines: [], nextSeq: 0 };
      this.logBuffers.set(runId, buf);
    }

    for (const entry of batch.entries) {
      const cleanLine = redactSecrets(entry.line, secretValues);
      const line: E2eLogLine = {
        seq: buf.nextSeq++,
        stream: entry.stream,
        ...(entry.source ? { source: redactSecrets(entry.source, secretValues) } : {}),
        line: cleanLine,
        at: entry.at,
      };
      const lineBytes = cleanLine.length + 64;
      buf.lines.push(line);
      buf.bytes += lineBytes;
      while (buf.lines.length > MAX_BUFFERED_LOG_LINES || (buf.bytes > MAX_BUFFERED_LOG_BYTES && buf.lines.length > 1)) {
        const dropped = buf.lines.shift();
        if (dropped) {
          buf.bytes -= dropped.line.length + 64;
        }
      }
      this.logEmitter.emit(runId, { kind: "line", line } satisfies E2eLogEvent);
    }
  }

  async recordArtifact(input: RecordArtifactInput & { orgId: string }): Promise<void> {
    if (isPlaywrightReportAttachment(input.name)) {
      // Keep relative attachments in S3/FS so Playwright HTML reports load them,
      // without cluttering the artifact table (ADR-0006).
      return;
    }

    let meta = this.runMeta.get(input.runId);
    if (!meta && isUuid(input.runId)) {
      const [row] = await this.deps.dbScope.system().query((tx) =>
        tx
          .select({
            orgId: e2eRuns.orgId,
            projectId: e2eRuns.projectId,
            componentIds: e2eRuns.componentIds,
            status: e2eRuns.status,
          })
          .from(e2eRuns)
          .where(eq(e2eRuns.id, input.runId))
          .limit(1),
      );
      if (row) {
        meta = { orgId: row.orgId, projectId: row.projectId, componentIds: row.componentIds };
        // Only cache for active runs so a late upload cannot re-create state for a settled run.
        if (!isTerminalRunStatus(row.status)) this.runMeta.set(input.runId, meta);
      }
    }

    const firstSlash = input.name.indexOf("/");
    const prefixSeg = firstSlash > 0 ? input.name.slice(0, firstSlash) : null;
    const componentId =
      prefixSeg && meta?.componentIds.includes(prefixSeg)
        ? prefixSeg
        : meta?.componentIds.length === 1
          ? meta.componentIds[0]!
          : null;

    await this.deps.dbScope.forOrg(input.orgId).query((tx) =>
      tx.insert(e2eRunArtifacts).values({
        orgId: input.orgId,
        e2eRunId: input.runId,
        componentId,
        type: input.type,
        name: input.name,
        storageKey: input.storageKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
      }),
    );
  }

  private async flushLogArtifact(orgId: string, runId: string): Promise<void> {
    const buf = this.logBuffers.get(runId);
    if (!buf || buf.lines.length === 0) return;

    const text = buf.lines
      .map((l) => `${l.at} [${l.stream}]${l.source ? ` (${l.source})` : ""} ${l.line}`)
      .join("\n");
    const stored = await TenantArtifactStore.forOrg(this.deps.artifacts, orgId).put(
      `e2e-runs/${runId}/run-output.log`,
      text,
      "text/plain; charset=utf-8",
    );

    await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx.insert(e2eRunArtifacts).values({
        orgId,
        e2eRunId: runId,
        componentId: null,
        type: "LOG",
        name: "run-output.log",
        storageKey: stored.storageKey,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      }),
    );
  }

  async onComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(runId)) return;

    const row = await this.deps.dbScope.system().query(async (tx) => {
      const [found] = await tx.select().from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1);
      return found ?? null;
    });
    if (!row) return;

    const finalStatus: E2eRunRow["status"] = this.cancelledRuns.has(runId)
      ? "CANCELLED"
      : payload.status;
    let settledStatus: E2eRunRow["status"] = row.status;

    if (!isTerminalRunStatus(row.status)) {
      await this.flushLogArtifact(row.orgId, runId).catch((err) => {
        console.warn(`[e2e] failed to flush log artifact for ${runId}:`, err);
      });

      const now = new Date();
      const [updated] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: finalStatus,
            exitCode: payload.exitCode,
            passed: payload.testSummary?.passed ?? null,
            failed: payload.testSummary?.failed ?? null,
            skipped: payload.testSummary?.skipped ?? null,
            durationMs: payload.durationMs,
            summaryMarkdown: payload.testSummary?.summaryMarkdown ?? null,
            commandResults: payload.commandResults ?? [],
            commitSha: payload.commitSha ?? row.commitSha,
            error: finalStatus === "CANCELLED" ? (payload.error ?? "Cancelled") : payload.error,
            completedAt: now,
            updatedAt: now,
          })
          // Status guard: a completion that arrives after the run was cancelled, timed out or failed
          // by the reconciler must not overwrite that terminal state.
          .where(
            and(
              eq(e2eRuns.orgId, row.orgId),
              eq(e2eRuns.id, runId),
              inArray(e2eRuns.status, ["QUEUED", "RUNNING"]),
            ),
          )
          .returning(),
      );

      if (updated) {
        settledStatus = updated.status;
      } else {
        const [current] = await this.deps.dbScope.forOrg(row.orgId).query((tx) =>
          tx
            .select({ status: e2eRuns.status })
            .from(e2eRuns)
            .where(and(eq(e2eRuns.orgId, row.orgId), eq(e2eRuns.id, runId)))
            .limit(1),
        );
        settledStatus = current?.status ?? row.status;
      }

      if (row.executionRef) {
        await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }

      if (updated && updated.postPrComment && updated.pullRequestNumber) {
        await this.postPrCommentForRun(updated).catch((err) => {
          console.warn(`[e2e] failed to post PR comment for ${runId}:`, err);
        });
      }
    } else if (row.executionRef) {
      await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
    }

    this.releaseRunState(runId);
    this.cancelledRuns.delete(runId);
    this.logEmitter.emit(runId, { kind: "done", status: settledStatus } satisfies E2eLogEvent);
  }

  private async postPrCommentForRun(run: E2eRunRow): Promise<void> {
    if (!run.pullRequestNumber) return;
    const runtime = await this.deps.registry.forProject(run.orgId, run.projectId).catch((err: unknown) => {
      console.warn(`[e2e] project runtime unavailable for PR comment on ${run.id}: ${errorMessage(err)}`);
      return null;
    });
    if (!runtime) return;

    const token = await resolveVcsTokenOrFake(runtime, `E2E run ${run.id}`);
    if (!token) return;

    const arts = await this.deps.dbScope.forOrg(run.orgId).query((tx) =>
      tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, run.orgId), eq(e2eRunArtifacts.e2eRunId, run.id))),
    );

    const body = renderStandaloneE2eComment({
      run,
      artifacts: arts,
      controlPlaneUrl: this.controlPlanePublicUrl,
    });

    await runtime.vcs.commentOnPr(
      {
        owner: runtime.primaryRepo.owner,
        repo: runtime.primaryRepo.repo,
        pullNumber: run.pullRequestNumber,
        body,
      },
      token,
    );
  }

  async cancelRun(orgId: string, runId: string, reason = "Cancelled by operator"): Promise<E2eRunDetailDto> {
    if (!isUuid(runId)) {
      throw new HttpError(404, "E2E run not found");
    }

    const row = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId)))
        .limit(1);
      return found ?? null;
    });
    if (!row) {
      throw new HttpError(404, "E2E run not found");
    }

    if (!isTerminalRunStatus(row.status)) {
      this.cancelledRuns.add(runId);
      await this.flushLogArtifact(orgId, runId).catch(() => undefined);
      const now = new Date();
      const cancelled = await this.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: "CANCELLED",
            error: reason,
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId), inArray(e2eRuns.status, ["QUEUED", "RUNNING"])),
          )
          .returning({ id: e2eRuns.id }),
      );

      if (row.executionRef) {
        await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }
      this.releaseRunState(runId);
      if (cancelled.length > 0) {
        this.logEmitter.emit(runId, { kind: "done", status: "CANCELLED" } satisfies E2eLogEvent);
      } else {
        // The run settled on its own between the read and the update; nothing was cancelled.
        this.cancelledRuns.delete(runId);
      }
    }

    return this.getRun(orgId, runId);
  }

  async listRuns(orgId: string, projectIdOrSlug: string, limit = 30): Promise<E2eRunSummaryDto[]> {
    const project = await this.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));

    const max = Math.min(Math.max(limit, 1), 100);
    const rows = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.projectId, project.id)))
        .orderBy(desc(e2eRuns.createdAt))
        .limit(max),
    );
    if (rows.length === 0) return [];

    const runIds = rows.map((r) => r.id);
    const arts = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, orgId), inArray(e2eRunArtifacts.e2eRunId, runIds))),
    );
    const artsByRun = new Map<string, E2eRunArtifactRow[]>();
    for (const art of arts) {
      const list = artsByRun.get(art.e2eRunId) ?? [];
      list.push(art);
      artsByRun.set(art.e2eRunId, list);
    }

    return rows.map((r) => this.toSummaryDto(r, artsByRun.get(r.id) ?? [], project.slug));
  }

  async getRun(orgId: string, runId: string): Promise<E2eRunDetailDto> {
    if (!isUuid(runId)) {
      throw new HttpError(404, "E2E run not found");
    }

    const result = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [row] = await tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId)))
        .limit(1);
      if (!row) return null;

      const [proj] = await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, row.projectId)))
        .limit(1);

      const arts = await tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, orgId), eq(e2eRunArtifacts.e2eRunId, row.id)));

      return { row, projectSlug: proj?.slug, arts };
    });

    if (!result) {
      throw new HttpError(404, "E2E run not found");
    }
    return this.toDetailDto(result.row, result.arts, result.projectSlug);
  }

  async getArtifactRow(orgId: string, runId: string, artifactId: string): Promise<E2eRunArtifactRow> {
    if (!isUuid(runId) || !isUuid(artifactId)) {
      throw new HttpError(404, "Artifact not found");
    }
    const row = await this.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(e2eRunArtifacts)
        .where(
          and(
            eq(e2eRunArtifacts.id, artifactId),
            eq(e2eRunArtifacts.e2eRunId, runId),
            eq(e2eRunArtifacts.orgId, orgId),
          ),
        )
        .limit(1);
      return found ?? null;
    });
    if (!row || !row.storageKey.startsWith(`orgs/${orgId}/`)) {
      throw new HttpError(404, "Artifact not found");
    }
    return row;
  }

  async getLogsSnapshot(
    orgId: string,
    runId: string,
    maxLines = 200,
  ): Promise<{ status: E2eRunRow["status"]; lines: E2eLogLine[] }> {
    const run = await this.getRun(orgId, runId);
    const clamped = Math.min(Math.max(maxLines, 1), 2000);
    const buf = this.logBuffers.get(runId);
    if (buf && buf.lines.length > 0) {
      return {
        status: run.status,
        lines: buf.lines.slice(-clamped),
      };
    }

    const logArtifact = run.artifacts.find((a) => a.type === "LOG" && a.name === "run-output.log");
    if (!logArtifact) {
      return { status: run.status, lines: [] };
    }

    try {
      const streamRes = await TenantArtifactStore.forOrg(this.deps.artifacts, orgId).getStream(
        logArtifact.storageKey,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of streamRes.stream) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
      }
      const rawText = Buffer.concat(chunks).toString("utf8");
      const rawLines = rawText.split("\n").filter((l) => l.length > 0);
      const startIdx = Math.max(0, rawLines.length - clamped);
      const parsedLines: E2eLogLine[] = rawLines.slice(startIdx).map((raw, idx) => {
        const m = raw.match(/^(\S+)\s+\[(stdout|stderr|system)\](?:\s+\(([^)]+)\))?\s?(.*)$/);
        if (m) {
          return {
            seq: startIdx + idx,
            at: m[1]!,
            stream: m[2] as "stdout" | "stderr" | "system",
            ...(m[3] ? { source: m[3] } : {}),
            line: m[4] ?? "",
          };
        }
        return {
          seq: startIdx + idx,
          at: run.createdAt,
          stream: "stdout",
          line: raw,
        };
      });
      return { status: run.status, lines: parsedLines };
    } catch {
      return { status: run.status, lines: [] };
    }
  }

  subscribeLogs(runId: string, listener: (event: E2eLogEvent) => void): () => void {
    this.logEmitter.on(runId, listener);
    return () => {
      this.logEmitter.off(runId, listener);
    };
  }

  async stopRunsForProject(orgId: string, projectId: string, reason = "Project deleted"): Promise<void> {
    const rows = await this.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ id: e2eRuns.id, status: e2eRuns.status, executionRef: e2eRuns.executionRef })
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.projectId, projectId))),
    );
    const tenantArtifacts = TenantArtifactStore.forOrg(this.deps.artifacts, orgId);

    for (const row of rows) {
      if (!isTerminalRunStatus(row.status)) {
        await this.cancelRun(orgId, row.id, reason).catch(() => undefined);
      } else if (row.executionRef) {
        await this.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }
      this.activeRunSpecs.delete(row.id);
      this.runMeta.delete(row.id);
      this.logBuffers.delete(row.id);
      this.cancelledRuns.delete(row.id);
      this.missingOrExitedSince.delete(row.id);
      await tenantArtifacts.deletePrefix(`e2e-runs/${row.id}/`).catch(() => undefined);
    }
  }

  async reconcileRuns(): Promise<void> {
    const active = await this.deps.dbScope.system().query((tx) =>
      tx
        .select()
        .from(e2eRuns)
        .where(inArray(e2eRuns.status, ["QUEUED", "RUNNING"])),
    );
    if (active.length === 0) return;

    const now = Date.now();
    for (const run of active) {
      const startedMs = (run.startedAt ?? run.createdAt).getTime();
      if (now - startedMs > run.timeoutSec * 1000) {
        await this.flushLogArtifact(run.orgId, run.id).catch(() => undefined);
        await this.deps.dbScope
          .forOrg(run.orgId)
          .query((tx) =>
            tx
              .update(e2eRuns)
              .set({
                status: "TIMED_OUT",
                error: `Standalone E2E timed out after ${run.timeoutSec}s`,
                completedAt: new Date(now),
                updatedAt: new Date(now),
              })
              .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), inArray(e2eRuns.status, ["QUEUED", "RUNNING"]))),
          )
          .catch(() => undefined);
        if (run.executionRef) {
          await this.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
        }
        this.releaseRunState(run.id);
        this.logEmitter.emit(run.id, { kind: "done", status: "TIMED_OUT" } satisfies E2eLogEvent);
        continue;
      }

      if (!run.executionRef) {
        if (now - run.createdAt.getTime() > this.reconcileGraceMs) {
          await this.deps.dbScope
            .forOrg(run.orgId)
            .query((tx) =>
              tx
                .update(e2eRuns)
                .set({
                  status: "FAILED",
                  error: "E2E sandbox never obtained an execution ref",
                  completedAt: new Date(now),
                  updatedAt: new Date(now),
                })
                .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), eq(e2eRuns.status, "QUEUED"))),
            )
            .catch(() => undefined);
          this.releaseRunState(run.id);
          this.logEmitter.emit(run.id, { kind: "done", status: "FAILED" } satisfies E2eLogEvent);
        }
        continue;
      }

      const inspected = await this.deps.executionPlane.inspect(run.executionRef).catch(() => null);
      if (!inspected) continue;

      if (inspected.state === "RUNNING") {
        this.missingOrExitedSince.delete(run.id);
        continue;
      }

      const firstSeen = this.missingOrExitedSince.get(run.id) ?? now;
      this.missingOrExitedSince.set(run.id, firstSeen);
      if (now - firstSeen < this.reconcileGraceMs) {
        continue;
      }

      await this.flushLogArtifact(run.orgId, run.id).catch(() => undefined);
      await this.deps.dbScope
        .forOrg(run.orgId)
        .query((tx) =>
          tx
            .update(e2eRuns)
            .set({
              status: "FAILED",
              exitCode: inspected.exitCode ?? 1,
              error: inspected.error ?? `E2E sandbox ${inspected.state.toLowerCase()} unexpectedly`,
              completedAt: new Date(now),
              updatedAt: new Date(now),
            })
            .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), inArray(e2eRuns.status, ["QUEUED", "RUNNING"]))),
        )
        .catch(() => undefined);
      await this.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
      this.releaseRunState(run.id);
      this.logEmitter.emit(run.id, { kind: "done", status: "FAILED" } satisfies E2eLogEvent);
    }
  }
}

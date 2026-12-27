import { redactSecrets, type E2eLogLine, type WorkerLogBatch } from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../artifacts/store.js";
import { e2eRunArtifacts, type E2eRunRow } from "../db/schema.js";
import { withheldLinesNotice } from "../execution/log-redaction.js";
import type { E2eContext, E2eLogEvent } from "./context.js";
import type { E2eReadModel } from "./read-model.js";

const MAX_BUFFERED_LOG_LINES = 10_000;
const MAX_BUFFERED_LOG_BYTES = 2 * 1024 * 1024;

/** Parses one line of the stored `run-output.log`; an unrecognised line is kept as raw stdout. */
function parseLogLine(raw: string, seq: number, fallbackAt: string): E2eLogLine {
  const m = raw.match(/^(\S+)\s+\[(stdout|stderr|system)\](?:\s+\(([^)]+)\))?\s?(.*)$/);
  if (!m) return { seq, at: fallbackAt, stream: "stdout", line: raw };
  return {
    seq,
    at: m[1]!,
    stream: m[2] as "stdout" | "stderr" | "system",
    ...(m[3] ? { source: m[3] } : {}),
    line: m[4] ?? "",
  };
}

/** Redacted run output: buffering, live subscription, the flushed log artifact and snapshots. */
export class E2eRunLogs {
  constructor(
    private readonly ctx: E2eContext,
    private readonly readModel: E2eReadModel,
  ) {}

  /** Values to redact from the run's output, or null when they cannot be determined. */
  async getSecretsForRun(orgId: string, projectId: string, runId: string): Promise<readonly string[] | null> {
    const spec = this.ctx.state.activeRunSpecs.get(runId);
    if (spec) {
      return Object.values(spec.resolvedSecrets);
    }
    const runtime = await this.ctx.projectRuntimeOrNull(orgId, projectId, runId, "log redaction secrets");
    return runtime ? Object.values(runtime.secrets) : null;
  }

  async onLogs(runId: string, batch: WorkerLogBatch): Promise<void> {
    const resolved = await this.ctx.resolveRunMeta(runId);
    // Logs arriving after the run settled are dropped: its output is already flushed and its
    // in-memory state released, and re-creating that state here would leak it forever.
    if (!resolved || resolved.settled) return;
    const { meta } = resolved;

    const secretValues = await this.getSecretsForRun(meta.orgId, meta.projectId, runId);
    // The run settled while its secrets were loading; a buffer created now would never be released.
    if (!this.ctx.state.runMeta.has(runId)) return;
    let buf = this.ctx.state.logBuffers.get(runId);
    if (!buf) {
      buf = { orgId: meta.orgId, projectId: meta.projectId, bytes: 0, lines: [], nextSeq: 0, storedSeq: 0 };
      this.ctx.state.logBuffers.set(runId, buf);
    }

    // Without the secret values nothing can be redacted, so a notice stands in for the lines.
    const entries: WorkerLogBatch["entries"] =
      secretValues || batch.entries.length === 0
        ? batch.entries
        : [
            {
              seq: batch.entries[0]!.seq,
              at: batch.entries[0]!.at,
              stream: "system",
              line: withheldLinesNotice(batch.entries.length),
            },
          ];
    const redactions = secretValues ?? [];

    for (const entry of entries) {
      const cleanLine = redactSecrets(entry.line, redactions);
      const line: E2eLogLine = {
        seq: buf.nextSeq++,
        stream: entry.stream,
        ...(entry.source ? { source: redactSecrets(entry.source, redactions) } : {}),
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
      this.ctx.state.logEmitter.emit(runId, { kind: "line", line } satisfies E2eLogEvent);
    }
  }

  async flushLogArtifact(orgId: string, runId: string): Promise<void> {
    const buf = this.ctx.state.logBuffers.get(runId);
    if (!buf || buf.storedSeq === buf.nextSeq) return;

    const flushedSeq = buf.nextSeq;
    const text = buf.lines
      .map((l) => `${l.at} [${l.stream}]${l.source ? ` (${l.source})` : ""} ${l.line}`)
      .join("\n");
    const stored = await TenantArtifactStore.forOrg(this.ctx.deps.artifacts, orgId).put(
      `e2e-runs/${runId}/run-output.log`,
      text,
      "text/plain; charset=utf-8",
    );

    await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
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
    buf.storedSeq = flushedSeq;
  }

  async getLogsSnapshot(
    orgId: string,
    runId: string,
    maxLines = 200,
  ): Promise<{ status: E2eRunRow["status"]; lines: E2eLogLine[] }> {
    const run = await this.readModel.getRun(orgId, runId);
    const clamped = Math.min(Math.max(maxLines, 1), 2000);
    const buf = this.ctx.state.logBuffers.get(runId);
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
      const streamRes = await TenantArtifactStore.forOrg(this.ctx.deps.artifacts, orgId).getStream(
        logArtifact.storageKey,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of streamRes.stream) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
      }
      const rawText = Buffer.concat(chunks).toString("utf8");
      const rawLines = rawText.split("\n").filter((l) => l.length > 0);
      const startIdx = Math.max(0, rawLines.length - clamped);
      const parsedLines = rawLines
        .slice(startIdx)
        .map((raw, idx) => parseLogLine(raw, startIdx + idx, run.createdAt));
      return { status: run.status, lines: parsedLines };
    } catch {
      return { status: run.status, lines: [] };
    }
  }

  subscribeLogs(runId: string, listener: (event: E2eLogEvent) => void): () => void {
    this.ctx.state.logEmitter.on(runId, listener);
    return () => {
      this.ctx.state.logEmitter.off(runId, listener);
    };
  }
}

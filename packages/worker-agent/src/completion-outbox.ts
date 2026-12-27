import fs from "node:fs";
import path from "node:path";
import { WorkerCompletePayloadSchema, type WorkerCompletePayload } from "@sdlc-ai/shared";
import { z } from "zod";
import {
  COMPLETE_RETRY_WINDOW_MS,
  CompletionDeliveryError,
  postComplete,
  type CompletionFailureReason,
  type RunTokenRefreshResult,
} from "./client.js";

/**
 * On-disk record of an undelivered completion. The run token is deliberately
 * NOT persisted (the file lives on a disk that sandboxed repo code can read);
 * a restarted daemon obtains a fresh run token through the refresh path.
 */
const PersistedCompletionSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  completeUrl: z.string().url(),
  enqueuedAt: z.number().int().nonnegative(),
  payload: WorkerCompletePayloadSchema,
});
type PersistedCompletion = z.infer<typeof PersistedCompletionSchema>;

export type CompletionOutcome = "delivered" | CompletionFailureReason;

export interface CompletionOutboxOptions {
  /** Directory for pending completions. `null` keeps them in memory only. */
  stateDir: string | null;
  fetchImpl?: typeof globalThis.fetch;
  /** Renews the run token (401 handling, and completions restored from disk). */
  refreshRunToken?: (runId: string) => Promise<RunTokenRefreshResult>;
  /** Total retry window per completion, measured from when it was first enqueued. */
  maxWindowMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  requestTimeoutMs?: number;
  log?: (message: string) => void;
  /** Called once a completion leaves the outbox (delivered, rejected, or expired). */
  onSettled?: (runId: string, outcome: CompletionOutcome) => void;
}

interface PendingEntry {
  runId: string;
  controller: AbortController;
  wake: (() => void) | null;
  settled: Promise<CompletionOutcome>;
}

/**
 * The payload to send. The control plane rejects a malformed one, which would lose the result, so it is
 * replaced by a FAILED result naming the invalid fields.
 */
function toDeliverablePayload(runId: string, payload: WorkerCompletePayload): WorkerCompletePayload {
  const parsed = WorkerCompletePayloadSchema.safeParse(payload);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "payload"))];
  return WorkerCompletePayloadSchema.parse({
    runId,
    status: "FAILED",
    exitCode: 1,
    error: `Worker produced an invalid completion (${fields.join(", ")})`,
  });
}

function fileNameFor(runId: string): string {
  return `${encodeURIComponent(runId)}.json`;
}

/**
 * Durable completion delivery for the sandbox daemon.
 *
 * A finished run's result is held in memory and mirrored to local disk until
 * the control plane acknowledges it, retried with exponential backoff + jitter
 * (see `postComplete`). While anything is pending the daemon keeps the sandbox
 * alive; after a daemon restart `restore()` resends what was left on disk.
 */
export class CompletionOutbox {
  private readonly options: CompletionOutboxOptions;
  private readonly pending = new Map<string, PendingEntry>();
  private stopped = false;

  constructor(options: CompletionOutboxOptions) {
    this.options = options;
  }

  get size(): number {
    return this.pending.size;
  }

  has(runId: string): boolean {
    return this.pending.has(runId);
  }

  pendingRunIds(): string[] {
    return [...this.pending.keys()];
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  private filePath(runId: string): string | null {
    return this.options.stateDir ? path.join(this.options.stateDir, fileNameFor(runId)) : null;
  }

  private persist(record: PersistedCompletion): void {
    const target = this.filePath(record.runId);
    if (!target || !this.options.stateDir) return;
    try {
      fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (err) {
      // Disk persistence is best-effort; the in-memory copy is still retried.
      this.log(
        `Could not persist pending completion for ${record.runId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private unpersist(runId: string): void {
    const target = this.filePath(runId);
    if (!target) return;
    try {
      fs.unlinkSync(target);
    } catch {
      // Never persisted or already removed.
    }
  }

  /**
   * Queues a completion and starts delivering it immediately. The returned
   * promise resolves (never rejects, and this never throws) once it is delivered, rejected or expired,
   * or with "aborted" when the outbox is stopped first (the file stays on disk).
   */
  enqueue(input: {
    runId: string;
    completeUrl: string;
    payload: WorkerCompletePayload;
    runToken: string | null;
    enqueuedAt?: number;
  }): Promise<CompletionOutcome> {
    const existing = this.pending.get(input.runId);
    if (existing) return existing.settled;

    const enqueuedAt = input.enqueuedAt ?? Date.now();
    const payload = toDeliverablePayload(input.runId, input.payload);
    if (input.enqueuedAt === undefined) {
      this.persist({ version: 1, runId: input.runId, completeUrl: input.completeUrl, enqueuedAt, payload });
    }

    const controller = new AbortController();
    const entry: PendingEntry = {
      runId: input.runId,
      controller,
      wake: null,
      settled: Promise.resolve("aborted"),
    };
    if (this.stopped) controller.abort();

    const refreshRunToken = this.options.refreshRunToken;
    // Completions restored after a restart keep their original deadline, but
    // always get at least one delivery attempt.
    const deadlineAtMs = enqueuedAt + (this.options.maxWindowMs ?? COMPLETE_RETRY_WINDOW_MS);

    entry.settled = postComplete({ completeUrl: input.completeUrl }, payload, input.runToken, {
      fetchImpl: this.options.fetchImpl,
      deadlineAtMs,
      baseDelayMs: this.options.baseDelayMs,
      maxDelayMs: this.options.maxDelayMs,
      requestTimeoutMs: this.options.requestTimeoutMs,
      refreshToken: refreshRunToken ? () => refreshRunToken(input.runId) : undefined,
      signal: controller.signal,
      registerWake: (wake) => {
        entry.wake = wake;
      },
      onRetry: ({ attempt, delayMs, error }) => {
        this.log(
          `Completion for ${input.runId} not delivered (attempt ${attempt}): ${error.message}; retrying in ${delayMs}ms`,
        );
      },
    })
      .then((): CompletionOutcome => "delivered")
      .catch((err: unknown): CompletionOutcome => {
        const reason: CompletionFailureReason = err instanceof CompletionDeliveryError ? err.reason : "rejected";
        if (reason !== "aborted") {
          this.log(
            `Completion for ${input.runId} was not delivered (${reason}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return reason;
      })
      .then((outcome) => {
        if (this.pending.get(input.runId) === entry) {
          this.pending.delete(input.runId);
        }
        if (outcome !== "aborted") {
          this.unpersist(input.runId);
          this.options.onSettled?.(input.runId, outcome);
        }
        return outcome;
      });

    this.pending.set(input.runId, entry);
    return entry.settled;
  }

  /**
   * Re-queues completions a previous daemon process left on disk. They carry no
   * token, so each one first goes through `refreshRunToken`.
   */
  restore(): string[] {
    const dir = this.options.stateDir;
    if (!dir) return [];
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }

    const restored: string[] = [];
    for (const name of names) {
      const full = path.join(dir, name);
      if (!name.endsWith(".json")) {
        if (name.endsWith(".tmp")) fs.rmSync(full, { force: true });
        continue;
      }
      let record: PersistedCompletion;
      try {
        const raw: unknown = JSON.parse(fs.readFileSync(full, "utf8"));
        record = PersistedCompletionSchema.parse(raw);
      } catch {
        this.log(`Discarding unreadable pending completion file ${name}`);
        fs.rmSync(full, { force: true });
        continue;
      }
      if (this.pending.has(record.runId)) continue;
      restored.push(record.runId);
      void this.enqueue({
        runId: record.runId,
        completeUrl: record.completeUrl,
        payload: record.payload,
        runToken: null,
        enqueuedAt: record.enqueuedAt,
      });
    }
    return restored;
  }

  /** Cuts every backoff sleep short so pending completions are retried right now. */
  kick(): void {
    for (const entry of this.pending.values()) {
      entry.wake?.();
    }
  }

  /** Resolves when nothing is pending, or after `timeoutMs`. Returns whether the outbox is empty. */
  async drain(timeoutMs: number): Promise<boolean> {
    if (this.pending.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    await Promise.race([Promise.all([...this.pending.values()].map((e) => e.settled)), timeout]);
    if (timer) clearTimeout(timer);
    return this.pending.size === 0;
  }

  /** Stops retrying. Undelivered completions stay on disk for the next daemon process. */
  async stop(): Promise<void> {
    this.stopped = true;
    const entries = [...this.pending.values()];
    for (const entry of entries) {
      entry.controller.abort();
    }
    await Promise.all(entries.map((e) => e.settled));
  }
}

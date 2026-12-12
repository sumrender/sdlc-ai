import {
  redactSecrets,
  RunSpecSchema,
  WorkerChatBatchSchema,
  WorkerCompletePayloadSchema,
  WorkerLogBatchSchema,
  WorkerUploadedArtifactSchema,
  type ArtifactType,
  type RunSpec,
  type WorkerChatEventInput,
  type WorkerCompletePayload,
  type WorkerLogEntry,
  type WorkerLogStream,
  type WorkerUploadedArtifact,
} from "@sdlc-ai/shared";
import type { HarnessChatEvent } from "./harness/types.js";

export interface ArtifactUploadInput {
  name: string;
  type: ArtifactType;
  contentType: string;
  data: Buffer;
}

export type LogFn = (line: string, stream?: WorkerLogStream, source?: string) => void;

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 50;
const MAX_POST_BATCH_SIZE = 200;
const MAX_QUEUE_ENTRIES = 2000;
const PREVIEW_READY_MAX_ATTEMPTS = 3;

/** Backoff applied to log/chat batch delivery while the control plane is unreachable. */
const BATCH_RETRY_BASE_MS = 500;
const BATCH_RETRY_MAX_MS = 15_000;
/** How long `close()` blocks the caller trying to drain a backlog. */
const DEFAULT_CLOSE_DRAIN_MS = 10_000;
/** How long a closed batcher keeps retrying in the background before giving up. */
const DEFAULT_CLOSE_LINGER_MS = 10 * 60_000;

/** Completion delivery: exponential backoff with jitter for a long bounded window. */
export const COMPLETE_RETRY_WINDOW_MS = 30 * 60_000;
const COMPLETE_RETRY_BASE_MS = 1_000;
const COMPLETE_RETRY_MAX_MS = 30_000;
const COMPLETE_REQUEST_TIMEOUT_MS = 30_000;
/** Safety margin subtracted from a non-refreshable token's expiry. */
const TOKEN_EXPIRY_MARGIN_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with "equal jitter": a value in [cap/2, cap] for the given attempt. */
export function backoffDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const cap = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt - 1, 0), 20));
  return Math.round(cap / 2 + (cap / 2) * random());
}

/** Network failures, 5xx, 408 and 429 are transient. Everything else in 4xx is a caller error. */
function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Reads the `exp` claim of a JWT without verifying it (the daemon only needs to
 * know how long retrying with this token can possibly succeed).
 */
export function decodeJwtExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const exp = (parsed as Record<string, unknown>).exp;
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

type BatchPostOutcome = "delivered" | "rejected" | "retry";

interface CloseOptions {
  /** Max time `close()` blocks while draining. */
  drainTimeoutMs?: number;
  /** Max time undelivered entries keep being retried in the background after `close()`. */
  lingerMs?: number;
}

const SPEC_MAX_ATTEMPTS = 6;

/**
 * Fetches the RunSpec, retrying network failures and 5xx responses with
 * exponential backoff (500ms, 1s, 2s, 4s, 8s). Auth/validation errors fail fast.
 */
export async function fetchRunSpec(specUrl: string, runToken: string): Promise<RunSpec> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= SPEC_MAX_ATTEMPTS; attempt += 1) {
    let response: Response | null = null;
    try {
      response = await fetch(specUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${runToken}`,
          Accept: "application/json",
        },
        // Bounded so a hung connection cannot leave the run stuck before it even starts.
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (response) {
      if (response.ok) {
        const raw: unknown = await response.json();
        return RunSpecSchema.parse(raw);
      }

      const body = await response.text().catch(() => "");
      const error = new Error(
        `Failed to fetch RunSpec (${response.status} ${response.statusText}): ${body.slice(0, 500)}`,
      );
      if (response.status < 500) {
        throw error;
      }
      lastError = error;
    }

    if (attempt < SPEC_MAX_ATTEMPTS) {
      await sleep(500 * 2 ** (attempt - 1));
    }
  }

  throw lastError ?? new Error("Failed to fetch RunSpec after retries");
}

export interface LogBatcherOptions {
  runId: string;
  logUrl: string;
  runToken: string;
  secrets?: readonly string[];
  flushIntervalMs?: number;
  maxBatchSize?: number;
  mirrorToConsole?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  /** Bounded backlog size; the oldest entries are dropped (and counted) beyond it. */
  maxQueueEntries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

interface BufferedLog {
  ts: string;
  stream: WorkerLogStream;
  source?: string;
  text: string;
}

/**
 * Buffers `{ ts, stream, text }` entries, redacts `runToken` + resolved secrets,
 * and flushes batches conforming to `WorkerLogBatchSchema` every 250ms or 50 lines.
 *
 * Delivery is at-least-once: a batch that fails with a network error, 5xx, 401,
 * 408 or 429 stays queued (same `seq`s) and is retried with exponential backoff.
 * The backlog is bounded; when it overflows the oldest lines are dropped and a
 * single "N log lines dropped" marker takes their place.
 */
export class LogBatcher {
  private readonly runId: string;
  private readonly logUrl: string;
  private runToken: string;
  private readonly secrets = new Set<string>();
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly mirrorToConsole: boolean;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly maxQueueEntries: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  private buffer: BufferedLog[] = [];
  /** Batch already assigned `seq`s that has not been acknowledged yet. */
  private pending: WorkerLogEntry[] | null = null;
  private droppedCount = 0;
  private failureCount = 0;
  private nextAttemptAt = 0;
  private nextSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private closed = false;

  constructor(options: LogBatcherOptions) {
    this.runId = options.runId;
    this.logUrl = options.logUrl;
    this.runToken = options.runToken;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.mirrorToConsole = options.mirrorToConsole ?? true;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxQueueEntries = Math.max(1, options.maxQueueEntries ?? MAX_QUEUE_ENTRIES);
    this.retryBaseMs = options.retryBaseMs ?? BATCH_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? BATCH_RETRY_MAX_MS;

    this.addSecrets([options.runToken, ...(options.secrets ?? [])]);

    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  addSecrets(values: readonly string[]): void {
    for (const value of values) {
      if (value.length > 0) {
        this.secrets.add(value);
      }
    }
  }

  updateRunToken(runToken: string): void {
    this.runToken = runToken;
    this.addSecrets([runToken]);
  }

  redact(text: string): string {
    if (this.secrets.size === 0 || text.length === 0) return text;
    return redactSecrets(text, [...this.secrets]);
  }

  /** Entries not yet acknowledged by the control plane (queued + in-flight batch). */
  get backlogSize(): number {
    return this.buffer.length + (this.pending?.length ?? 0);
  }

  private hasBacklog(): boolean {
    return this.pending !== null || this.buffer.length > 0 || this.droppedCount > 0;
  }

  push(text: string, stream: WorkerLogStream = "stdout", source?: string): void {
    const clean = this.redact(text);
    const cleanSource = source ? this.redact(source) : undefined;
    if (this.mirrorToConsole) {
      const target = stream === "stderr" ? process.stderr : process.stdout;
      const formatted = cleanSource ? `[${cleanSource}] ${clean}` : clean;
      target.write(`${formatted}\n`);
    }
    if (this.closed) return;
    if (this.buffer.length >= this.maxQueueEntries) {
      this.buffer.shift();
      this.droppedCount += 1;
    }
    this.buffer.push({ ts: new Date().toISOString(), stream, ...(cleanSource ? { source: cleanSource } : {}), text: clean });
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  readonly log: LogFn = (line, stream = "stdout", source?: string) => {
    this.push(line, stream, source);
  };

  private formBatch(): WorkerLogEntry[] {
    const chunkLimit = Math.max(this.maxBatchSize, MAX_POST_BATCH_SIZE);
    const entries: WorkerLogEntry[] = [];
    if (this.droppedCount > 0) {
      const dropped = this.droppedCount;
      this.droppedCount = 0;
      entries.push({
        seq: this.nextSeq++,
        stream: "system",
        line: `[worker-agent] ${dropped} log line${dropped === 1 ? "" : "s"} dropped (control plane unreachable; log backlog exceeded ${this.maxQueueEntries} entries)`,
        at: new Date().toISOString(),
      });
    }
    for (const item of this.buffer.splice(0, chunkLimit)) {
      entries.push({
        seq: this.nextSeq++,
        stream: item.stream,
        ...(item.source ? { source: item.source } : {}),
        line: item.text,
        at: item.ts,
      });
    }
    return entries;
  }

  private async postBatch(entries: WorkerLogEntry[]): Promise<BatchPostOutcome> {
    const payload = WorkerLogBatchSchema.parse({ runId: this.runId, entries });
    try {
      const res = await this.fetchImpl(this.logUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.runToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return "delivered";
      // 401 is retried: the daemon refreshes the run token out of band.
      if (isTransientStatus(res.status) || res.status === 401) {
        process.stderr.write(`[worker-agent] log flush failed (${res.status}); will retry\n`);
        return "retry";
      }
      process.stderr.write(
        `[worker-agent] log flush rejected (${res.status}); dropping ${entries.length} entr${entries.length === 1 ? "y" : "ies"}\n`,
      );
      return "rejected";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[worker-agent] log flush error: ${this.redact(msg)}; will retry\n`);
      return "retry";
    }
  }

  private async drain(): Promise<void> {
    while (this.hasBacklog()) {
      if (!this.pending) {
        this.pending = this.formBatch();
        if (this.pending.length === 0) {
          this.pending = null;
          return;
        }
      }
      const outcome = await this.postBatch(this.pending);
      if (outcome === "retry") {
        this.failureCount += 1;
        this.nextAttemptAt = Date.now() + backoffDelayMs(this.failureCount, this.retryBaseMs, this.retryMaxMs);
        return;
      }
      this.pending = null;
      this.failureCount = 0;
      this.nextAttemptAt = 0;
    }
  }

  /**
   * Sends everything queued. While backing off after a failed attempt this is a
   * no-op unless `force` is set, so a down control plane is not hammered.
   */
  async flush(force = false): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
    }
    if (!this.hasBacklog()) return;
    if (!force && Date.now() < this.nextAttemptAt) return;
    if (this.inFlight) {
      // Another caller started a drain while we were waiting.
      await this.inFlight;
      return;
    }

    this.inFlight = this.drain();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  /**
   * Stops accepting new lines and drains the backlog. Blocks for at most
   * `drainTimeoutMs`; anything still undelivered keeps being retried in the
   * background for `lingerMs` before it is finally dropped.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const drainDeadline = Date.now() + (options.drainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_MS);
    await this.flush(true);
    this.closed = true;
    while (this.hasBacklog() && Date.now() < drainDeadline) {
      const waitMs = Math.min(Math.max(this.nextAttemptAt - Date.now(), 10), drainDeadline - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      await this.flush();
    }
    if (!this.hasBacklog()) return;

    const lingerDeadline = Date.now() + (options.lingerMs ?? DEFAULT_CLOSE_LINGER_MS);
    const linger = setInterval(() => {
      if (!this.hasBacklog()) {
        clearInterval(linger);
        return;
      }
      if (Date.now() >= lingerDeadline) {
        clearInterval(linger);
        process.stderr.write(
          `[worker-agent] giving up on ${this.backlogSize} undelivered log entr${this.backlogSize === 1 ? "y" : "ies"} for run ${this.runId}\n`,
        );
        this.buffer = [];
        this.pending = null;
        this.droppedCount = 0;
        return;
      }
      void this.flush();
    }, Math.max(this.flushIntervalMs, 250));
    linger.unref?.();
  }
}

export interface ChatBatcherOptions {
  runId: string;
  chatUrl: string;
  runToken: string;
  secrets?: readonly string[];
  flushIntervalMs?: number;
  maxBatchSize?: number;
  fetchImpl?: typeof globalThis.fetch;
  /** Bounded backlog size; the oldest events are dropped (and counted) beyond it. */
  maxQueueEntries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

const DEFAULT_CHAT_FLUSH_INTERVAL_MS = 150;
const DEFAULT_CHAT_MAX_BATCH_SIZE = 25;

/**
 * Buffers structured chat events, coalesces updates with matching `itemKey`
 * before each flush, redacts secrets, and posts to `POST /internal/runs/:runId/chat`.
 *
 * Same delivery contract as `LogBatcher`: transient failures keep the batch
 * queued and retry with backoff; the backlog is bounded with drop-oldest and a
 * single "N chat events dropped" marker.
 */
export class ChatBatcher {
  private readonly runId: string;
  private readonly chatUrl: string;
  private runToken: string;
  private readonly secrets = new Set<string>();
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly maxQueueEntries: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  private buffer: WorkerChatEventInput[] = [];
  /** Batch that has been posted at least once and not acknowledged yet. */
  private pending: WorkerChatEventInput[] | null = null;
  private droppedCount = 0;
  private failureCount = 0;
  private nextAttemptAt = 0;
  private nextSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private closed = false;

  constructor(options: ChatBatcherOptions) {
    this.runId = options.runId;
    this.chatUrl = options.chatUrl;
    this.runToken = options.runToken;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_CHAT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_CHAT_MAX_BATCH_SIZE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxQueueEntries = Math.max(1, options.maxQueueEntries ?? MAX_QUEUE_ENTRIES);
    this.retryBaseMs = options.retryBaseMs ?? BATCH_RETRY_BASE_MS;
    this.retryMaxMs = options.retryMaxMs ?? BATCH_RETRY_MAX_MS;

    this.addSecrets([options.runToken, ...(options.secrets ?? [])]);
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  addSecrets(values: readonly string[]): void {
    for (const value of values) {
      if (value.length > 0) this.secrets.add(value);
    }
  }

  updateRunToken(runToken: string): void {
    this.runToken = runToken;
    this.addSecrets([runToken]);
  }

  private redactText(text: string): string {
    if (this.secrets.size === 0 || text.length === 0) return text;
    return redactSecrets(text, [...this.secrets]);
  }

  private redactValue(val: unknown): unknown {
    if (typeof val === "string") return this.redactText(val);
    if (Array.isArray(val)) return val.map((v) => this.redactValue(v));
    if (val !== null && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.redactValue(v);
      }
      return out;
    }
    return val;
  }

  push(event: HarnessChatEvent): void {
    if (this.closed) return;
    const seq = this.nextSeq++;
    const item: WorkerChatEventInput = {
      seq,
      itemKey: event.itemKey ?? null,
      kind: event.kind,
      role: event.role ?? "assistant",
      text: this.redactText(event.text ?? ""),
      ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
      ...(event.toolStatus !== undefined ? { toolStatus: event.toolStatus } : {}),
      ...(event.toolInput !== undefined
        ? {
            toolInput:
              event.toolInput === null
                ? null
                : (this.redactValue(event.toolInput) as Record<string, unknown>),
          }
        : {}),
      ...(event.toolOutput !== undefined
        ? { toolOutput: event.toolOutput === null ? null : this.redactText(event.toolOutput) }
        : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(event.delivery !== undefined ? { delivery: event.delivery } : {}),
      ...(event.skillName !== undefined ? { skillName: event.skillName } : {}),
      at: event.at ?? new Date().toISOString(),
    };

    if (item.itemKey) {
      const existingIdx = this.buffer.findIndex((b) => b.itemKey === item.itemKey);
      if (existingIdx !== -1) {
        const prev = this.buffer[existingIdx]!;
        this.buffer[existingIdx] = {
          ...prev,
          ...item,
          toolInput: item.toolInput !== undefined ? item.toolInput : prev.toolInput,
          toolOutput: item.toolOutput !== undefined ? item.toolOutput : prev.toolOutput,
        };
        return;
      }
    }

    if (this.buffer.length >= this.maxQueueEntries) {
      this.buffer.shift();
      this.droppedCount += 1;
    }
    this.buffer.push(item);
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  readonly onChatEvent = (event: HarnessChatEvent): void => {
    this.push(event);
  };

  /** Events not yet acknowledged by the control plane (queued + in-flight batch). */
  get backlogSize(): number {
    return this.buffer.length + (this.pending?.length ?? 0);
  }

  private hasBacklog(): boolean {
    return this.pending !== null || this.buffer.length > 0 || this.droppedCount > 0;
  }

  private formBatch(): WorkerChatEventInput[] {
    const events: WorkerChatEventInput[] = [];
    if (this.droppedCount > 0) {
      const dropped = this.droppedCount;
      this.droppedCount = 0;
      events.push({
        seq: this.nextSeq++,
        itemKey: null,
        kind: "system",
        role: "system",
        text: `${dropped} chat event${dropped === 1 ? "" : "s"} dropped (control plane unreachable; chat backlog exceeded ${this.maxQueueEntries} entries)`,
        at: new Date().toISOString(),
      });
    }
    events.push(...this.buffer.splice(0, MAX_POST_BATCH_SIZE));
    return events;
  }

  private async postBatch(events: WorkerChatEventInput[]): Promise<BatchPostOutcome> {
    const payload = WorkerChatBatchSchema.parse({ runId: this.runId, events });
    try {
      const res = await this.fetchImpl(this.chatUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.runToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return "delivered";
      if (isTransientStatus(res.status) || res.status === 401) {
        process.stderr.write(`[worker-agent] chat flush failed (${res.status}); will retry\n`);
        return "retry";
      }
      process.stderr.write(
        `[worker-agent] chat flush rejected (${res.status}); dropping ${events.length} event${events.length === 1 ? "" : "s"}\n`,
      );
      return "rejected";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[worker-agent] chat flush error: ${this.redactText(msg)}; will retry\n`);
      return "retry";
    }
  }

  private async drain(): Promise<void> {
    while (this.hasBacklog()) {
      if (!this.pending) {
        this.pending = this.formBatch();
        if (this.pending.length === 0) {
          this.pending = null;
          return;
        }
      }
      const outcome = await this.postBatch(this.pending);
      if (outcome === "retry") {
        this.failureCount += 1;
        this.nextAttemptAt = Date.now() + backoffDelayMs(this.failureCount, this.retryBaseMs, this.retryMaxMs);
        return;
      }
      this.pending = null;
      this.failureCount = 0;
      this.nextAttemptAt = 0;
    }
  }

  /** See `LogBatcher.flush`. */
  async flush(force = false): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
    }
    if (!this.hasBacklog()) return;
    if (!force && Date.now() < this.nextAttemptAt) return;
    if (this.inFlight) {
      await this.inFlight;
      return;
    }

    this.inFlight = this.drain();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  /** See `LogBatcher.close`. */
  async close(options: CloseOptions = {}): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const drainDeadline = Date.now() + (options.drainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_MS);
    await this.flush(true);
    this.closed = true;
    while (this.hasBacklog() && Date.now() < drainDeadline) {
      const waitMs = Math.min(Math.max(this.nextAttemptAt - Date.now(), 10), drainDeadline - Date.now());
      if (waitMs > 0) await sleep(waitMs);
      await this.flush();
    }
    if (!this.hasBacklog()) return;

    const lingerDeadline = Date.now() + (options.lingerMs ?? DEFAULT_CLOSE_LINGER_MS);
    const linger = setInterval(() => {
      if (!this.hasBacklog()) {
        clearInterval(linger);
        return;
      }
      if (Date.now() >= lingerDeadline) {
        clearInterval(linger);
        process.stderr.write(
          `[worker-agent] giving up on ${this.backlogSize} undelivered chat event${this.backlogSize === 1 ? "" : "s"} for run ${this.runId}\n`,
        );
        this.buffer = [];
        this.pending = null;
        this.droppedCount = 0;
        return;
      }
      void this.flush();
    }, Math.max(this.flushIntervalMs, 250));
    linger.unref?.();
  }
}

export async function uploadArtifact(
  spec: Pick<RunSpec, "artifactUploadUrl">,
  input: ArtifactUploadInput,
  runToken: string,
): Promise<WorkerUploadedArtifact> {
  const form = new FormData();
  form.append("type", input.type);
  form.append("name", input.name);
  form.append("contentType", input.contentType);
  const blob = new Blob([new Uint8Array(input.data)], { type: input.contentType });
  form.append("file", blob, input.name);

  const response = await fetch(spec.artifactUploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${runToken}`,
      "X-Artifact-Type": input.type,
      "X-Artifact-Name": encodeURIComponent(input.name),
    },
    body: form,
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Failed to upload artifact "${input.name}" (${response.status} ${response.statusText}): ${body.slice(0, 500)}`,
    );
  }
  const raw: unknown = await response.json();
  return WorkerUploadedArtifactSchema.parse(raw);
}

export type RunTokenRefreshResult =
  /** A (possibly new) valid token was obtained. */
  | { kind: "refreshed"; token: string }
  /** The control plane answered and refused: the run can no longer be completed by this worker. */
  | { kind: "rejected" }
  /** The control plane could not be reached; try again later. */
  | { kind: "unavailable" };

export type CompletionFailureReason =
  /** Non-retryable response (4xx other than 401-after-refresh / 408 / 429). */
  | "rejected"
  /** The bounded retry window (or the token's lifetime) elapsed. */
  | "expired"
  /** Delivery was stopped by the caller; the completion is still pending. */
  | "aborted";

export class CompletionDeliveryError extends Error {
  readonly reason: CompletionFailureReason;
  readonly status: number | null;

  constructor(message: string, reason: CompletionFailureReason, status: number | null = null) {
    super(message);
    this.name = "CompletionDeliveryError";
    this.reason = reason;
    this.status = status;
  }
}

export interface PostCompleteOptions {
  fetchImpl?: typeof globalThis.fetch;
  /** Total time to keep retrying transient failures. Defaults to 30 minutes. */
  maxWindowMs?: number;
  /** Absolute deadline (epoch ms); overrides `maxWindowMs` (used when resuming a persisted completion). */
  deadlineAtMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  requestTimeoutMs?: number;
  /**
   * Obtains a fresh run token. Called when the control plane answers 401 or when
   * no token is available (completion restored from disk). Without it the retry
   * window is additionally bounded by the token's own expiry.
   */
  refreshToken?: () => Promise<RunTokenRefreshResult>;
  /** Stops retrying (the promise rejects with reason "aborted"). */
  signal?: AbortSignal;
  /** Lets the caller cut the current backoff sleep short (e.g. before shutdown). */
  registerWake?: (wake: () => void) => void;
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
  random?: () => number;
}

function interruptibleSleep(
  ms: number,
  signal: AbortSignal | undefined,
  registerWake: ((wake: () => void) => void) | undefined,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    // Deliberately ref'd: an awaited backoff must keep the process alive, otherwise a
    // one-shot worker with no other handles exits mid-retry and loses the completion.
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    registerWake?.(done);
  });
}

/**
 * Delivers a run completion durably.
 *
 * A control-plane deploy stops the single API task before the replacement is
 * up, so the API can be unreachable for a minute or more. Transient failures
 * (network errors, 5xx, 408, 429) are therefore retried with exponential backoff
 * and jitter for a long bounded window instead of being dropped. A 401 triggers
 * one token refresh (when a refresh path exists) and is then retried. Any other
 * 4xx is final. The control plane claims completions atomically, so resending
 * the same payload is safe.
 */
export async function postComplete(
  spec: Pick<RunSpec, "completeUrl">,
  payload: WorkerCompletePayload,
  runToken: string | null,
  options: PostCompleteOptions = {},
): Promise<void> {
  const validated = WorkerCompletePayloadSchema.parse(payload);
  const body = JSON.stringify(validated);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseDelayMs = options.baseDelayMs ?? COMPLETE_RETRY_BASE_MS;
  const maxDelayMs = options.maxDelayMs ?? COMPLETE_RETRY_MAX_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? COMPLETE_REQUEST_TIMEOUT_MS;
  const random = options.random ?? Math.random;

  let token = runToken;
  let deadline = options.deadlineAtMs ?? Date.now() + (options.maxWindowMs ?? COMPLETE_RETRY_WINDOW_MS);
  if (!options.refreshToken && token) {
    // No way to renew the token: retrying past its expiry can never succeed.
    const expiresAt = decodeJwtExpiryMs(token);
    if (expiresAt !== null) {
      deadline = Math.min(deadline, expiresAt - TOKEN_EXPIRY_MARGIN_MS);
    }
  }

  let attempt = 0;
  let lastError: Error = new Error("postComplete was not attempted");
  /** A 401 is answered with one refresh + immediate resend; a second 401 in a row backs off. */
  let refreshedAfter401 = false;

  const refresh = async (): Promise<"ok" | "retry"> => {
    if (!options.refreshToken) {
      throw new CompletionDeliveryError(`${lastError.message} (no token refresh path)`, "rejected", 401);
    }
    const result = await options.refreshToken().catch((): RunTokenRefreshResult => ({ kind: "unavailable" }));
    if (result.kind === "refreshed") {
      token = result.token;
      return "ok";
    }
    if (result.kind === "rejected") {
      throw new CompletionDeliveryError(
        `${lastError.message} (run token refresh was refused; the run is no longer active on the control plane)`,
        "rejected",
        401,
      );
    }
    lastError = new Error(`${lastError.message} (run token refresh unavailable)`);
    return "retry";
  };

  while (true) {
    if (options.signal?.aborted) {
      throw new CompletionDeliveryError("postComplete aborted while the completion was still pending", "aborted");
    }

    let resendNow = false;
    if (!token) {
      lastError = new Error("postComplete has no run token");
      await refresh();
      resendNow = token !== null;
    } else {
      let response: Response | null = null;
      try {
        response = await fetchImpl(spec.completeUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }

      if (response) {
        if (response.ok) return;
        const errText = await response.text().catch(() => "");
        lastError = new Error(
          `postComplete failed (${response.status} ${response.statusText}): ${errText.slice(0, 500)}`,
        );
        if (response.status === 401) {
          if (refreshedAfter401) {
            // Already refreshed once for this 401 streak: back off before trying again.
            refreshedAfter401 = false;
          } else {
            const refreshed = await refresh();
            refreshedAfter401 = refreshed === "ok";
            resendNow = refreshed === "ok";
          }
        } else {
          refreshedAfter401 = false;
          if (!isTransientStatus(response.status)) {
            throw new CompletionDeliveryError(lastError.message, "rejected", response.status);
          }
        }
      } else {
        refreshedAfter401 = false;
      }
    }

    if (resendNow) continue;

    attempt += 1;
    const delayMs = backoffDelayMs(attempt, baseDelayMs, maxDelayMs, random);
    if (Date.now() + delayMs > deadline) {
      throw new CompletionDeliveryError(
        `postComplete gave up after ${attempt} attempt${attempt === 1 ? "" : "s"}: ${lastError.message}`,
        "expired",
      );
    }
    options.onRetry?.({ attempt, delayMs, error: lastError });
    await interruptibleSleep(delayMs, options.signal, options.registerWake);
  }
}

export interface PreviewReadyPayload {
  targetPort: number;
  bridgePort: number;
}

export async function postPreviewReady(
  previewReadyUrl: string,
  runToken: string,
  payload: PreviewReadyPayload,
): Promise<void> {
  const body = JSON.stringify(payload);
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= PREVIEW_READY_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(previewReadyUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runToken}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        return;
      }
      const errText = await response.text().catch(() => "");
      const error = new Error(
        `postPreviewReady failed (${response.status} ${response.statusText}): ${errText.slice(0, 500)}`,
      );
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw error;
      }
      lastError = error;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (
        lastError.message.startsWith("postPreviewReady failed (4") &&
        !lastError.message.startsWith("postPreviewReady failed (429")
      ) {
        throw lastError;
      }
    }

    if (attempt < PREVIEW_READY_MAX_ATTEMPTS) {
      await sleep(attempt * 500);
    }
  }

  throw lastError ?? new Error("postPreviewReady failed after retries");
}

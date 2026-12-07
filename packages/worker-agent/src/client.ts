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
const COMPLETE_MAX_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
}

interface BufferedLog {
  ts: string;
  stream: WorkerLogStream;
  source?: string;
  text: string;
}

/**
 * Buffers `{ ts, stream, text }` entries, redacts `runToken` + resolved secrets,
 * and flushes batches conforming to `WorkerLogBatchSchema` every 500ms or 50 lines.
 */
export class LogBatcher {
  private readonly runId: string;
  private readonly logUrl: string;
  private runToken: string;
  private readonly secrets = new Set<string>();
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly mirrorToConsole: boolean;

  private buffer: BufferedLog[] = [];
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

  push(text: string, stream: WorkerLogStream = "stdout", source?: string): void {
    const clean = this.redact(text);
    const cleanSource = source ? this.redact(source) : undefined;
    if (this.mirrorToConsole) {
      const target = stream === "stderr" ? process.stderr : process.stdout;
      const formatted = cleanSource ? `[${cleanSource}] ${clean}` : clean;
      target.write(`${formatted}\n`);
    }
    if (this.closed) return;
    if (this.buffer.length >= MAX_QUEUE_ENTRIES) {
      this.buffer.shift();
    }
    this.buffer.push({ ts: new Date().toISOString(), stream, ...(cleanSource ? { source: cleanSource } : {}), text: clean });
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  readonly log: LogFn = (line, stream = "stdout", source?: string) => {
    this.push(line, stream, source);
  };

  async flush(): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
      if (this.buffer.length === 0) return;
    }
    if (this.buffer.length === 0) return;

    const chunkLimit = Math.max(this.maxBatchSize, MAX_POST_BATCH_SIZE);

    const run = async (): Promise<void> => {
      while (this.buffer.length > 0) {
        const batchItems = this.buffer.splice(0, chunkLimit);
        const entries: WorkerLogEntry[] = batchItems.map((item) => ({
          seq: this.nextSeq++,
          stream: item.stream,
          ...(item.source ? { source: item.source } : {}),
          line: item.text,
          at: item.ts,
        }));

        const payload = WorkerLogBatchSchema.parse({
          runId: this.runId,
          entries,
        });

        try {
          const res = await fetch(this.logUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.runToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            process.stderr.write(`[worker-agent] log flush failed (${res.status})\n`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[worker-agent] log flush error: ${this.redact(msg)}\n`);
        }
      }
    };

    this.inFlight = run();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    this.closed = true;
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
}

const DEFAULT_CHAT_FLUSH_INTERVAL_MS = 150;
const DEFAULT_CHAT_MAX_BATCH_SIZE = 25;

/**
 * Buffers structured chat events, coalesces updates with matching `itemKey`
 * before each flush, redacts secrets, and posts to `POST /internal/runs/:runId/chat`.
 */
export class ChatBatcher {
  private readonly runId: string;
  private readonly chatUrl: string;
  private runToken: string;
  private readonly secrets = new Set<string>();
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  private buffer: WorkerChatEventInput[] = [];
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

    if (this.buffer.length >= MAX_QUEUE_ENTRIES) {
      this.buffer.shift();
    }
    this.buffer.push(item);
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  readonly onChatEvent = (event: HarnessChatEvent): void => {
    this.push(event);
  };

  async flush(): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
      if (this.buffer.length === 0) return;
    }
    if (this.buffer.length === 0) return;

    const run = async (): Promise<void> => {
      while (this.buffer.length > 0) {
        const events = this.buffer.splice(0, MAX_POST_BATCH_SIZE);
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
          if (!res.ok) {
            process.stderr.write(`[worker-agent] chat flush failed (${res.status})\n`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[worker-agent] chat flush error: ${this.redactText(msg)}\n`);
        }
      }
    };

    this.inFlight = run();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
    this.closed = true;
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

export async function postComplete(
  spec: Pick<RunSpec, "completeUrl">,
  payload: WorkerCompletePayload,
  runToken: string,
): Promise<void> {
  const validated = WorkerCompletePayloadSchema.parse(payload);
  const body = JSON.stringify(validated);

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(spec.completeUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runToken}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        return;
      }
      const errText = await response.text().catch(() => "");
      const error = new Error(
        `postComplete failed (${response.status} ${response.statusText}): ${errText.slice(0, 500)}`,
      );
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw error;
      }
      lastError = error;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // Do not retry non-retryable 4xx validation errors thrown above.
      if (lastError.message.startsWith("postComplete failed (4") && !lastError.message.startsWith("postComplete failed (429")) {
        throw lastError;
      }
    }

    if (attempt < COMPLETE_MAX_ATTEMPTS) {
      await sleep(attempt * 500);
    }
  }

  throw lastError ?? new Error("postComplete failed after retries");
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

  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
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

    if (attempt < COMPLETE_MAX_ATTEMPTS) {
      await sleep(attempt * 500);
    }
  }

  throw lastError ?? new Error("postPreviewReady failed after retries");
}

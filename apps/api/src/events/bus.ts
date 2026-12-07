import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import {
  EventTypeSchema,
  SseMessageSchema,
  type AgentChatItemDto,
  type EventType,
  type SseMessage,
  type TokenUsage,
} from "@sdlc-ai/shared";
import { events, tasks, type EventRow } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";

export const SDLC_EVENTS_CHANNEL = "sdlc_events";
export const MAX_PG_NOTIFY_BYTES = 7500;

function serialize(row: EventRow): Extract<SseMessage, { kind: "event" }>["event"] {
  return {
    ...row,
    type: EventTypeSchema.parse(row.type),
    createdAt: row.createdAt.toISOString(),
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function safePrefix(value: string, length: number): string {
  if (length <= 0) return "";
  let end = Math.min(length, value.length);
  if (end > 0 && end < value.length && isHighSurrogate(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Truncates `value` so that `Buffer.byteLength(JSON.stringify(result), "utf8") <= maxJsonBytes`,
 * accurately accounting for multi-byte UTF-8, surrogate pairs, and JSON escape sequences.
 */
function truncateForJsonBytes(value: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2) return "";
  if (Buffer.byteLength(JSON.stringify(value), "utf8") <= maxJsonBytes) return value;

  const suffix = "… [truncated]";
  if (Buffer.byteLength(JSON.stringify(suffix), "utf8") > maxJsonBytes) {
    let low = 0;
    let high = suffix.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(JSON.stringify(safePrefix(suffix, mid)), "utf8") <= maxJsonBytes) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return safePrefix(suffix, low);
  }

  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${safePrefix(value, mid)}${suffix}`;
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${safePrefix(value, low)}${suffix}`;
}

/**
 * Serializes an SSE message for PostgreSQL `NOTIFY`, guaranteeing the UTF-8
 * payload stays strictly below PostgreSQL's 8000-byte NOTIFY limit.
 */
export function serializeForNotify(message: SseMessage, maxBytes = MAX_PG_NOTIFY_BYTES): string {
  const full = JSON.stringify(message);
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }

  if (message.kind === "agent_usage") {
    return full;
  }

  if (message.kind === "agent_chat") {
    const strippedToolOutput: SseMessage = {
      ...message,
      truncated: true,
      item: {
        ...message.item,
        toolOutput: null,
      },
    };
    const out1 = JSON.stringify(strippedToolOutput);
    if (Buffer.byteLength(out1, "utf8") <= maxBytes) {
      return out1;
    }

    const strippedToolInput: SseMessage = {
      ...strippedToolOutput,
      item: {
        ...strippedToolOutput.item,
        toolInput: null,
      },
    };
    const out2 = JSON.stringify(strippedToolInput);
    if (Buffer.byteLength(out2, "utf8") <= maxBytes) {
      return out2;
    }

    const emptyEnvelope = JSON.stringify({
      ...strippedToolInput,
      item: {
        ...strippedToolInput.item,
        text: "",
      },
    });
    const emptyEnvelopeBytes = Buffer.byteLength(emptyEnvelope, "utf8");
    const textBudget = Math.max(2, maxBytes - emptyEnvelopeBytes + 2);
    const compacted: SseMessage = {
      ...strippedToolInput,
      item: {
        ...strippedToolInput.item,
        text: truncateForJsonBytes(strippedToolInput.item.text, textBudget),
      },
    };
    const out3 = JSON.stringify(compacted);
    if (Buffer.byteLength(out3, "utf8") <= maxBytes) {
      return out3;
    }
    return JSON.stringify({
      ...strippedToolInput,
      item: {
        ...strippedToolInput.item,
        text: "[truncated]",
      },
    });
  }

  if (message.kind === "agent_output") {
    const emptyEnvelope = JSON.stringify({ ...message, line: "" });
    const emptyEnvelopeBytes = Buffer.byteLength(emptyEnvelope, "utf8");
    // `line: ""` already includes the 2 quote bytes of the JSON string value.
    const lineJsonBudget = Math.max(2, maxBytes - emptyEnvelopeBytes + 2);
    const truncated = {
      ...message,
      line: truncateForJsonBytes(message.line, lineJsonBudget),
    };
    const encoded = JSON.stringify(truncated);
    if (Buffer.byteLength(encoded, "utf8") <= maxBytes) {
      return encoded;
    }
    return JSON.stringify({
      ...message,
      line: "[truncated]",
    });
  }

  const keys = Object.keys(message.event.payload).slice(0, 20);
  const compact: SseMessage = {
    ...message,
    event: {
      ...message.event,
      payload: { _truncated: true, keys },
    },
  };
  const compactEncoded = JSON.stringify(compact);
  if (Buffer.byteLength(compactEncoded, "utf8") <= maxBytes) {
    return compactEncoded;
  }
  return JSON.stringify({
    ...message,
    event: {
      ...message.event,
      payload: { _truncated: true },
    },
  });
}

export interface PgNotifyListenClient {
  listen(channel: string, onnotify: (value: string) => void): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): Promise<unknown>;
  end(options?: { timeout?: number }): Promise<void>;
}

export type PgClientFactory = (databaseUrl: string) => PgNotifyListenClient;

function defaultPgClientFactory(databaseUrl: string): PgNotifyListenClient {
  return postgres(databaseUrl, {
    max: 2,
    idle_timeout: 20,
    connect_timeout: 30,
    onnotice: () => undefined,
  });
}

const MAX_CACHED_TASK_SCOPES = 10_000;

export interface TaskEventScope {
  orgId: string;
  projectId: string;
}

export class EventBus {
  private readonly emitter = new EventEmitter();
  private readonly taskScope = new Map<string, TaskEventScope>();
  private dbScope: DbScope | null;
  private pgClient: PgNotifyListenClient | null = null;
  private listenHandle: { unlisten(): Promise<void> } | null = null;
  private connectedUrl: string | null = null;
  private connectInFlight: Promise<void> | null = null;

  constructor(dbScope?: DbScope) {
    this.dbScope = dbScope ?? null;
    this.emitter.setMaxListeners(0);
  }

  setDbScope(dbScope: DbScope): void {
    this.dbScope = dbScope;
  }

  async connect(
    databaseUrl: string,
    clientFactory: PgClientFactory = defaultPgClientFactory,
  ): Promise<void> {
    if (this.pgClient && this.connectedUrl === databaseUrl) {
      return;
    }
    if (this.connectInFlight) {
      await this.connectInFlight;
      if (this.pgClient && this.connectedUrl === databaseUrl) {
        return;
      }
    }

    const doConnect = async (): Promise<void> => {
      await this.close();

      const client = clientFactory(databaseUrl);
      try {
        const handle = await client.listen(SDLC_EVENTS_CHANNEL, (rawPayload) => {
          try {
            const parsedJson: unknown = JSON.parse(rawPayload);
            const parsedMsg = SseMessageSchema.safeParse(parsedJson);
            if (parsedMsg.success) {
              this.emitter.emit("message", parsedMsg.data);
            }
          } catch {
            // Ignore malformed NOTIFY payloads from external writers.
          }
        });

        this.pgClient = client;
        this.listenHandle = handle;
        this.connectedUrl = databaseUrl;
      } catch (err) {
        await client.end({ timeout: 1 }).catch(() => undefined);
        throw err;
      }
    };

    this.connectInFlight = doConnect();
    try {
      await this.connectInFlight;
    } finally {
      this.connectInFlight = null;
    }
  }

  async close(): Promise<void> {
    const handle = this.listenHandle;
    const client = this.pgClient;
    this.listenHandle = null;
    this.pgClient = null;
    this.connectedUrl = null;

    if (handle) {
      await handle.unlisten().catch(() => undefined);
    }
    if (client) {
      await client.end({ timeout: 5 }).catch(() => undefined);
    }
  }

  bindTaskScope(taskId: string, orgId: string, projectId: string): void {
    if (!this.taskScope.has(taskId) && this.taskScope.size >= MAX_CACHED_TASK_SCOPES) {
      const oldestKey = this.taskScope.keys().next().value;
      if (oldestKey !== undefined) {
        this.taskScope.delete(oldestKey);
      }
    }
    this.taskScope.set(taskId, { orgId, projectId });
  }

  unbindTask(taskId: string): void {
    this.taskScope.delete(taskId);
  }

  private async resolveTaskScope(taskId: string, explicit?: Partial<TaskEventScope>): Promise<TaskEventScope> {
    if (explicit?.orgId && explicit?.projectId) {
      this.bindTaskScope(taskId, explicit.orgId, explicit.projectId);
      return { orgId: explicit.orgId, projectId: explicit.projectId };
    }

    const cached = this.taskScope.get(taskId);
    const cachedOrgId = explicit?.orgId ?? cached?.orgId;
    const cachedProjectId = explicit?.projectId ?? cached?.projectId;
    if (cachedOrgId && cachedProjectId) {
      this.bindTaskScope(taskId, cachedOrgId, cachedProjectId);
      return { orgId: cachedOrgId, projectId: cachedProjectId };
    }

    if (this.dbScope) {
      const [row] = await this.dbScope.system().query((tx) =>
        tx
          .select({ orgId: tasks.orgId, projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .limit(1),
      );
      if (row) {
        const orgId = explicit?.orgId ?? row.orgId;
        const projectId = explicit?.projectId ?? row.projectId;
        this.bindTaskScope(taskId, orgId, projectId);
        return { orgId, projectId };
      }
    }

    return {
      orgId: cachedOrgId ?? "",
      projectId: cachedProjectId ?? "",
    };
  }

  async emit(
    taskId: string,
    type: EventType,
    payload: Record<string, unknown> = {},
    scope?: Partial<TaskEventScope>,
  ): Promise<EventRow> {
    if (!this.dbScope) {
      throw new Error(`EventBus requires DbScope to persist event "${type}" for task "${taskId}"`);
    }
    const resolved = await this.resolveTaskScope(taskId, scope);
    if (!resolved.orgId) {
      throw new Error(`Cannot emit event "${type}" for task "${taskId}" without orgId`);
    }

    const [row] = await this.dbScope.forOrg(resolved.orgId).query((tx) =>
      tx.insert(events).values({ orgId: resolved.orgId, taskId, type, payload }).returning(),
    );
    if (!row) {
      throw new Error(`Failed to persist event "${type}" for task "${taskId}"`);
    }
    await this.publish({
      kind: "event",
      orgId: resolved.orgId,
      projectId: resolved.projectId,
      event: serialize(row),
    });
    return row;
  }

  output(
    taskId: string,
    ref: { agentRunId?: string; testRunId?: string },
    line: string,
    scope?: Partial<TaskEventScope>,
  ): void {
    const cached = this.taskScope.get(taskId);
    const orgId = scope?.orgId ?? cached?.orgId ?? "";
    if (!orgId) return;
    const projectId = scope?.projectId ?? cached?.projectId ?? "";
    const msg: SseMessage = {
      kind: "agent_output",
      orgId,
      projectId,
      taskId,
      agentRunId: ref.agentRunId ?? null,
      testRunId: ref.testRunId ?? null,
      line,
      at: new Date().toISOString(),
    };
    void this.publish(msg).catch(() => undefined);
  }

  usage(
    taskId: string,
    agentRunId: string,
    usage: TokenUsage,
    scope?: Partial<TaskEventScope>,
  ): void {
    const cached = this.taskScope.get(taskId);
    const orgId = scope?.orgId ?? cached?.orgId ?? "";
    if (!orgId) return;
    const projectId = scope?.projectId ?? cached?.projectId ?? "";
    const msg: SseMessage = {
      kind: "agent_usage",
      orgId,
      projectId,
      taskId,
      agentRunId,
      usage,
      at: new Date().toISOString(),
    };
    void this.publish(msg).catch(() => undefined);
  }

  chat(
    taskId: string,
    item: AgentChatItemDto,
    scope?: Partial<TaskEventScope>,
    truncated?: boolean,
  ): void {
    const cached = this.taskScope.get(taskId);
    const orgId = scope?.orgId ?? cached?.orgId ?? "";
    if (!orgId) return;
    const projectId = scope?.projectId ?? cached?.projectId ?? "";
    const msg: SseMessage = {
      kind: "agent_chat",
      orgId,
      projectId,
      taskId,
      item,
      ...(truncated ? { truncated: true } : {}),
    };
    void this.publish(msg).catch(() => undefined);
  }

  async publish(message: SseMessage): Promise<void> {
    if (this.pgClient) {
      try {
        const serialized = serializeForNotify(message);
        await this.pgClient.notify(SDLC_EVENTS_CHANNEL, serialized);
        return;
      } catch {
        // Fall back to in-process broadcast if PG NOTIFY fails.
      }
    }
    this.emitter.emit("message", message);
  }

  subscribe(listener: (message: SseMessage) => void): () => void {
    this.emitter.on("message", listener);
    return () => this.emitter.off("message", listener);
  }
}

export const bus = new EventBus();

export function messageOrgId(message: SseMessage): string {
  return message.orgId;
}

export function messageTaskId(message: SseMessage): string {
  return message.kind === "event" ? message.event.taskId : message.taskId;
}

export function messageProjectId(message: SseMessage): string {
  return message.projectId;
}

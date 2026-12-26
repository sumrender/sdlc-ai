import path from "node:path";
import type { splitProviderAndModel } from "./opencode.js";
import type { OpenCodeServerManager } from "./opencode-server.js";
import type { PromptSkill } from "./shared.js";

export interface OpenCodeSessionInfo {
  id?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
}

interface SessionInfoResponse {
  data?: OpenCodeSessionInfo;
}

interface SessionMessagesResponse {
  data?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
}

export interface CreateSessionInput {
  title: string;
  agentName: string;
  model: ReturnType<typeof splitProviderAndModel>;
  repoDir: string;
}

export interface SendPromptInput {
  text: string;
  skill?: PromptSkill | null;
  /** How a message sent to an already executing session is delivered. */
  delivery?: "queue" | "steer";
}

const SESSION_CALL_TIMEOUT_MS = 5000;

function sessionPath(sessionId: string, suffix = ""): string {
  return `/api/session/${encodeURIComponent(sessionId)}${suffix}`;
}

/** The `opencode serve` session endpoints the harness uses, with their request schemas. */
export class OpenCodeSessionApi {
  constructor(private readonly server: Pick<OpenCodeServerManager, "requestJson">) {}

  async create(input: CreateSessionInput): Promise<string> {
    const { model } = input;
    const created = await this.server.requestJson<SessionInfoResponse>("POST", "/api/session", {
      title: input.title,
      agent: input.agentName,
      model: {
        providerID: model.provider,
        id: model.modelId,
        ...(model.variant ? { variant: model.variant } : {}),
      },
      location: { directory: path.resolve(input.repoDir) },
    });
    const id = created.data?.id;
    if (!id) throw new Error("opencode POST /api/session did not return session id");
    return id;
  }

  async exists(sessionId: string): Promise<boolean> {
    try {
      const res = await this.server.requestJson<SessionInfoResponse>("GET", sessionPath(sessionId));
      return Boolean(res.data?.id);
    } catch {
      return false;
    }
  }

  async getInfo(sessionId: string): Promise<OpenCodeSessionInfo | undefined> {
    const res = await this.server.requestJson<SessionInfoResponse>(
      "GET",
      sessionPath(sessionId),
      undefined,
      SESSION_CALL_TIMEOUT_MS,
    );
    return res.data;
  }

  /** Text of the latest assistant message, or "" when there is none or it cannot be read. */
  async getLatestAssistantText(sessionId: string): Promise<string> {
    const msgs = await this.server
      .requestJson<SessionMessagesResponse>(
        "GET",
        sessionPath(sessionId, "/message?limit=10"),
        undefined,
        SESSION_CALL_TIMEOUT_MS,
      )
      .catch(() => null);
    const latestAssistant = msgs?.data?.find((m) => m.type === "assistant");
    return (latestAssistant?.content ?? [])
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("\n")
      .trim();
  }

  /**
   * Asks the server to stop a session and waits for the acknowledgement. Used on
   * every cancellation path so an aborted run never leaves a session executing.
   */
  async interrupt(sessionId: string): Promise<void> {
    await this.server
      .requestJson("POST", sessionPath(sessionId, "/interrupt"), undefined, SESSION_CALL_TIMEOUT_MS)
      .catch(() => undefined);
  }

  async rejectPermission(sessionId: string, requestId: string): Promise<void> {
    await this.server.requestJson(
      "POST",
      sessionPath(sessionId, `/permission/${encodeURIComponent(requestId)}/reply`),
      { decision: "reject", message: "Permission denied in headless SDLC worker" },
      SESSION_CALL_TIMEOUT_MS,
    );
  }

  /** Sends a prompt, or invokes a slash command when the attached skill is one. */
  async sendPrompt(
    sessionId: string,
    input: SendPromptInput,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const { text, skill } = input;
    const delivery = input.delivery ? { delivery: input.delivery } : {};
    if (skill?.skillKind === "command" && skill.skillName) {
      const body = { name: skill.skillName, text, ...delivery };
      await this.server.requestJson("POST", sessionPath(sessionId, "/command"), body, timeoutMs, signal);
      return;
    }
    const body = {
      text,
      ...delivery,
      ...(skill?.skillName ? { skills: [{ id: skill.skillName }] } : {}),
    };
    await this.server.requestJson("POST", sessionPath(sessionId, "/prompt"), body, timeoutMs, signal);
  }
}

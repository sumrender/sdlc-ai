import type { TokenUsage, WorkerChatEventInput, WorkerLogStream } from "@sdlc-ai/shared";
import type { RunControlMonitor } from "../control.js";

export type HarnessChatEvent = Omit<WorkerChatEventInput, "seq" | "at"> & { at?: string };

export type AgentPermissionMode = "read-only" | "full";

export interface HarnessProviderEntry {
  baseUrl?: string;
  apiKeySecret?: string;
}

export type HarnessMcpServerEntry =
  | {
      type: "remote";
      id: string;
      name?: string;
      timeoutMs?: number;
    }
  | {
      type: "local";
      id: string;
      name?: string;
      command: readonly string[];
      cwd?: string;
      environment?: Record<string, string>;
      timeoutMs?: number;
    };

export interface HarnessRunOptions {
  runId: string;
  repoDir: string;
  agentName: string;
  agentDescription: string;
  agentRolePrompt: string;
  permissionMode: AgentPermissionMode;
  model: string;
  prompt: string;
  llmProxyUrl: string;
  mcpProxyUrl?: string;
  mcpServers?: readonly HarnessMcpServerEntry[];
  runToken: string;
  providers?: Record<string, HarnessProviderEntry>;
  sessionId?: string | null;
  timeoutMs: number;
  env?: Record<string, string>;
  secrets?: readonly string[];
  signal?: AbortSignal;
  control?: RunControlMonitor;
  onLine: (line: string, stream?: WorkerLogStream) => void;
  onChatEvent?: (event: HarnessChatEvent) => void;
  /** Reports every OpenCode session this run creates or resumes (used to attribute proxy traffic). */
  onSessionId?: (sessionId: string) => void;
}

export interface HarnessResult {
  text: string;
  sessionId: string | null;
  exitCode: number;
  timedOut: boolean;
  cancelled?: boolean;
  usage?: TokenUsage;
}

export interface AgentHarness {
  run(options: HarnessRunOptions): Promise<HarnessResult>;
}

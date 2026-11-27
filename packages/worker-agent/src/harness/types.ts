import type { TokenUsage, WorkerLogStream } from "@sdlc-ai/shared";
import type { RunControlMonitor } from "../control.js";

export type AgentPermissionMode = "read-only" | "full";

export interface HarnessProviderEntry {
  baseUrl?: string;
  apiKeySecret?: string;
}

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
  runToken: string;
  providers?: Record<string, HarnessProviderEntry>;
  sessionId?: string | null;
  timeoutMs: number;
  env?: Record<string, string>;
  secrets?: readonly string[];
  signal?: AbortSignal;
  control?: RunControlMonitor;
  onLine: (line: string, stream?: WorkerLogStream) => void;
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

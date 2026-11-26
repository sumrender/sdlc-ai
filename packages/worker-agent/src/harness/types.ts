import type { WorkerLogStream } from "@sdlc-ai/shared";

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
  onLine: (line: string, stream?: WorkerLogStream) => void;
}

export interface HarnessResult {
  text: string;
  sessionId: string | null;
  exitCode: number;
  timedOut: boolean;
}

export interface AgentHarness {
  run(options: HarnessRunOptions): Promise<HarnessResult>;
}

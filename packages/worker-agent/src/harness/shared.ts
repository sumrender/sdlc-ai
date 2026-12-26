import fs from "node:fs";
import path from "node:path";
import { redactSecrets, type AgentSkillKind, type TokenUsage } from "@sdlc-ai/shared";
import { tailText, type RunCommandOptions, type RunCommandResult } from "../shell.js";
import type { StepUsage } from "./event-formatter.js";
import type { HarnessResult, HarnessRunOptions } from "./types.js";

export type JsonObject = Record<string, unknown>;

export type CommandRunner = (
  bin: string,
  args: readonly string[],
  options?: RunCommandOptions,
) => Promise<RunCommandResult>;

export function asObject(val: unknown): JsonObject | null {
  return val !== null && typeof val === "object" && !Array.isArray(val) ? (val as JsonObject) : null;
}

export function asString(val: unknown): string | null {
  return typeof val === "string" ? val : null;
}

export function asNonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

export function asNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function pick(obj: unknown, ...paths: string[]): unknown {
  for (const p of paths) {
    let cur: unknown = obj;
    for (const key of p.split(".")) {
      if (cur === null || cur === undefined || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      cur = (cur as JsonObject)[key];
    }
    if (cur !== undefined && cur !== null) return cur;
  }
  return undefined;
}

export function collectHarnessSecrets(
  options: Pick<HarnessRunOptions, "runToken" | "secrets" | "env" | "mcpServers">,
): string[] {
  const mcpSecrets = (options.mcpServers ?? []).flatMap((srv) =>
    srv.type === "local" && srv.environment ? Object.values(srv.environment).filter((v) => v.length >= 4) : [],
  );
  return [
    options.runToken,
    ...(options.secrets ?? []),
    ...Object.values(options.env ?? {}).filter((v) => v.length >= 4),
    ...mcpSecrets,
  ].filter((s) => s.length > 0);
}

export interface SecretScrubber {
  scrub: (text: string) => string;
  scrubValue: (val: unknown) => unknown;
  capOutput: (raw: string | null) => string | null;
}

export function createSecretScrubber(secrets: readonly string[]): SecretScrubber {
  const scrub = (s: string): string => (secrets.length > 0 ? redactSecrets(s, secrets) : s);
  const scrubValue = (val: unknown): unknown => {
    if (typeof val === "string") return scrub(val);
    if (Array.isArray(val)) return val.map(scrubValue);
    if (val !== null && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = scrubValue(v);
      }
      return out;
    }
    return val;
  };
  const capOutput = (raw: string | null): string | null => {
    if (!raw) return null;
    const clean = scrub(raw);
    return clean.length <= 32_768 ? clean : `${clean.slice(0, 32_768)}\n… [truncated]`;
  };
  return { scrub, scrubValue, capOutput };
}

export function recordStepUsage(
  totalUsage: TokenUsage,
  step: StepUsage,
  control?: HarnessRunOptions["control"],
): void {
  totalUsage.inputTokens += step.inputTokens;
  totalUsage.outputTokens += step.outputTokens;
  totalUsage.reasoningTokens += step.reasoningTokens;
  totalUsage.cacheReadTokens += step.cacheReadTokens;
  totalUsage.cacheWriteTokens += step.cacheWriteTokens;
  if (step.costUsd !== null) {
    totalUsage.costUsd = (totalUsage.costUsd ?? 0) + step.costUsd;
  }
  control?.addStepUsage(step);
}

export function formatSteerContinuationPrompt(steers: readonly string[]): string {
  const lines = steers.map((msg, i) => (steers.length > 1 ? `${i + 1}. ${msg}` : msg)).join("\n");
  return `Operator steering instruction(s) received while running:\n${lines}\n\nAcknowledge and follow these instructions as you continue and complete the task.`;
}

export function formatSteerLogSummary(steers: readonly string[]): string {
  const joined = steers.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ");
  const truncated = joined.length <= 160 ? joined : `${joined.slice(0, 159)}…`;
  return `[control] ⚡ Steer: ${truncated}`;
}

async function readGitWorkspaceSummary(
  execCommand: CommandRunner,
  repoDir: string,
): Promise<{ status: string; diffStat: string }> {
  if (!fs.existsSync(path.join(repoDir, ".git"))) {
    return { status: "", diffStat: "" };
  }
  let status = "";
  let diffStat = "";
  try {
    const statusRes = await execCommand("git", ["status", "--short"], { cwd: repoDir, timeoutMs: 5000 });
    if (statusRes.exitCode === 0) status = statusRes.stdout.trim();
  } catch {
    // Ignore git probe errors.
  }
  try {
    const diffRes = await execCommand("git", ["diff", "--stat"], { cwd: repoDir, timeoutMs: 5000 });
    if (diffRes.exitCode === 0) diffStat = diffRes.stdout.trim();
  } catch {
    // Ignore git probe errors.
  }
  return { status, diffStat };
}

export async function buildFallbackContextPrompt(
  execCommand: CommandRunner,
  basePrompt: string,
  repoDir: string,
  priorProse: string,
  steers: readonly string[],
): Promise<string> {
  const sections: string[] = [basePrompt.trim()];
  const gitSummary = await readGitWorkspaceSummary(execCommand, repoDir);
  if (gitSummary.status || gitSummary.diffStat) {
    const parts: string[] = [];
    if (gitSummary.status) parts.push(`git status --short:\n${gitSummary.status}`);
    if (gitSummary.diffStat) parts.push(`git diff --stat:\n${gitSummary.diffStat}`);
    sections.push(`## Current Workspace State\n\n\`\`\`\n${parts.join("\n\n")}\n\`\`\``);
  }
  const proseTail = tailText(priorProse.trim(), 3000).trim();
  if (proseTail) {
    sections.push(`## Prior Agent Output (tail)\n\n${proseTail}`);
  }
  if (steers.length > 0) {
    sections.push(
      `## Operator Steering Instructions\n\n${steers.map((s, idx) => `${idx + 1}. ${s}`).join("\n")}`,
    );
  }
  sections.push("Continue from the current workspace state and complete the task.");
  return sections.filter((s) => s.length > 0).join("\n\n");
}

export async function buildResumePrompt(input: {
  execCommand: CommandRunner;
  basePrompt: string;
  repoDir: string;
  sessionId: string | null;
  steers: readonly string[];
  accumulatedProse: string;
  allSteers: readonly string[];
}): Promise<string> {
  if (input.steers.length > 0) {
    return input.sessionId
      ? formatSteerContinuationPrompt(input.steers)
      : buildFallbackContextPrompt(
          input.execCommand,
          input.basePrompt,
          input.repoDir,
          input.accumulatedProse,
          input.allSteers,
        );
  }
  return input.sessionId
    ? "Continue from where you left off and finish the task."
    : buildFallbackContextPrompt(
        input.execCommand,
        input.basePrompt,
        input.repoDir,
        input.accumulatedProse,
        input.allSteers,
      );
}

/** Skill or slash command the operator attached to a prompt. */
export interface PromptSkill {
  skillName: string;
  skillKind: AgentSkillKind | null;
}

export interface ControlInterruptionOutcome {
  cancelled: boolean;
  nextPrompt: string;
  nextSkill: PromptSkill | null;
}

export async function handleControlInterruption(input: {
  control: HarnessRunOptions["control"];
  currentPrompt: string;
  sessionId: string | null;
  execCommand: CommandRunner;
  basePrompt: string;
  repoDir: string;
  accumulatedProse: string;
  accumulatedSteers: string[];
  scrub: (s: string) => string;
  onLine: HarnessRunOptions["onLine"];
  onChatEvent?: HarnessRunOptions["onChatEvent"];
}): Promise<ControlInterruptionOutcome> {
  const { control } = input;
  if (!control) return { cancelled: false, nextPrompt: input.currentPrompt, nextSkill: null };

  if (control.isPauseRequested()) {
    input.onLine("[control] Run paused; waiting for resume…", "system");
    input.onChatEvent?.({
      kind: "system",
      role: "system",
      text: "Run paused; waiting for resume…",
    });
    const waitRes = await control.waitWhilePaused();
    if (waitRes.action === "cancel") {
      return { cancelled: true, nextPrompt: input.currentPrompt, nextSkill: null };
    }
    const steersAfterPause = control.getLastConsumedSteers();
    const lastSteer = steersAfterPause[steersAfterPause.length - 1];
    if (waitRes.steerMessages.length > 0) {
      input.accumulatedSteers.push(...waitRes.steerMessages);
      input.onLine(input.scrub(formatSteerLogSummary(waitRes.steerMessages)), "system");
    } else {
      input.onLine("[control] Resuming run", "system");
      input.onChatEvent?.({
        kind: "system",
        role: "system",
        text: "Resumed run",
      });
    }
    return {
      cancelled: false,
      nextPrompt: await buildResumePrompt({
        execCommand: input.execCommand,
        basePrompt: input.basePrompt,
        repoDir: input.repoDir,
        sessionId: input.sessionId,
        steers: waitRes.steerMessages,
        accumulatedProse: input.accumulatedProse,
        allSteers: input.accumulatedSteers,
      }),
      nextSkill: lastSteer?.skillName
        ? { skillName: lastSteer.skillName, skillKind: lastSteer.skillKind ?? "skill" }
        : null,
    };
  }

  const steerItems = control.consumeSteers();
  const steers = steerItems.map((s) => s.message);
  if (steers.length > 0) {
    input.accumulatedSteers.push(...steers);
    input.onLine(input.scrub(formatSteerLogSummary(steers)), "system");
    await control.reportState("RUNNING");
    const lastSteer = steerItems[steerItems.length - 1];
    return {
      cancelled: false,
      nextPrompt: await buildResumePrompt({
        execCommand: input.execCommand,
        basePrompt: input.basePrompt,
        repoDir: input.repoDir,
        sessionId: input.sessionId,
        steers,
        accumulatedProse: input.accumulatedProse,
        allSteers: input.accumulatedSteers,
      }),
      nextSkill: lastSteer?.skillName
        ? { skillName: lastSteer.skillName, skillKind: lastSteer.skillKind ?? "skill" }
        : null,
    };
  }

  return {
    cancelled: false,
    nextPrompt: await buildResumePrompt({
      execCommand: input.execCommand,
      basePrompt: input.basePrompt,
      repoDir: input.repoDir,
      sessionId: input.sessionId,
      steers: [],
      accumulatedProse: input.accumulatedProse,
      allSteers: input.accumulatedSteers,
    }),
    nextSkill: null,
  };
}

export function cancelledHarnessResult(
  text: string,
  sessionId: string | null,
  usage: TokenUsage,
  exitCode = 1,
): HarnessResult {
  return {
    text,
    sessionId,
    exitCode,
    timedOut: false,
    cancelled: true,
    usage,
  };
}

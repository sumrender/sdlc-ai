import { HERO_PREVIEW_LOGS, type PreviewLogEntry } from "../../data/site-content";

export type LogServiceFilter = "all" | PreviewLogEntry["service"];

export const LOG_SERVICE_FILTERS: readonly LogServiceFilter[] = ["all", "web", "api", "postgres"];

export const INITIAL_TTL_MINUTES = 28;
const TTL_STEP_MINUTES = 30;
const MAX_TTL_MINUTES = 240;

export function extendTtl(minutes: number): number {
  return Math.min(MAX_TTL_MINUTES, minutes + TTL_STEP_MINUTES);
}

export function filterPreviewLogs(filter: LogServiceFilter): readonly PreviewLogEntry[] {
  return filter === "all" ? HERO_PREVIEW_LOGS : HERO_PREVIEW_LOGS.filter((entry) => entry.service === filter);
}

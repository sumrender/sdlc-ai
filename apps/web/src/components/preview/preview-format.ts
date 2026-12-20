import type { PreviewStatus } from "@sdlc-ai/shared";
import type { BadgeProps } from "~/components/ui/badge";

export const PREVIEW_STATUS_VARIANT: Record<PreviewStatus, NonNullable<BadgeProps["variant"]>> = {
  STARTING: "info",
  RUNNING: "success",
  STOPPING: "secondary",
  STOPPED: "secondary",
  FAILED: "destructive",
};

export const PREVIEW_STATUS_LABEL: Record<PreviewStatus, string> = {
  STARTING: "Starting…",
  RUNNING: "Live",
  STOPPING: "Stopping…",
  STOPPED: "Stopped",
  FAILED: "Failed",
};

export const MAX_UI_PREVIEW_LOG_LINES = 1_000;

export function formatPreviewHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== "/" ? `${parsed.host}${parsed.pathname}` : parsed.host;
  } catch {
    return url;
  }
}

export function formatRemaining(expiresAtIso: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAtIso) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "Expired";
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}s left`;
  const mins = Math.ceil(totalSec / 60);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
}

export function formatLogTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString(undefined, { hour12: false });
}

/**
 * Opens a blank tab synchronously (to avoid popup blockers), fetches a
 * short-lived preview session URL, and navigates the tab to it. Closes the
 * blank tab if the session request fails.
 */
export async function openPreviewSessionWindow(
  fetchSession: () => Promise<{ url: string }>,
): Promise<void> {
  const win = window.open("about:blank", "_blank");
  try {
    const session = await fetchSession();
    if (win) {
      win.opener = null;
      win.location.href = session.url;
    } else {
      window.open(session.url, "_blank", "noopener,noreferrer");
    }
  } catch {
    win?.close();
  }
}

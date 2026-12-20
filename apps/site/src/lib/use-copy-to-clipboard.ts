import { useCallback, useEffect, useState } from "react";

export type CopyStatus = "idle" | "copied" | "failed";

/**
 * Clipboard copy with a transient status that falls back to `idle` after
 * `resetMs`. Shared by `CopyButton` and the MCP setup-prompt button.
 */
export function useCopyToClipboard(resetMs: number): {
  status: CopyStatus;
  copy: (value: string) => Promise<void>;
} {
  const [status, setStatus] = useState<CopyStatus>("idle");

  useEffect(() => {
    if (status === "idle") return;
    const id = window.setTimeout(() => setStatus("idle"), resetMs);
    return () => window.clearTimeout(id);
  }, [status, resetMs]);

  const copy = useCallback(async (value: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setStatus("failed");
        return;
      }
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }, []);

  return { status, copy };
}

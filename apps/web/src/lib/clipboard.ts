import { useCallback, useEffect, useRef, useState } from "react";

export type CopyState = "idle" | "copied" | "failed";

/** Writes to the clipboard; resolves `false` instead of throwing when it is unavailable or denied. */
export async function copyText(value: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/** Selects an element's text (or an input's value) so the user can copy it with the keyboard. */
export function selectElementText(element: HTMLElement | null): void {
  if (!element || typeof window === "undefined") return;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    element.focus();
    element.select();
    return;
  }
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  selection.selectAllChildren(element);
}

/**
 * Copy-to-clipboard with a visible failure state. Clipboard access is denied
 * on insecure origins, in unfocused documents and by permission policy; for
 * values that are shown only once the caller passes `fallbackTargetId` so the
 * text is selected for a manual copy instead of failing silently.
 */
export function useCopyToClipboard(options: { resetMs?: number; fallbackTargetId?: string } = {}) {
  const { resetMs = 2000, fallbackTargetId } = options;
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = useCallback(
    async (value: string) => {
      if (timer.current) clearTimeout(timer.current);
      const ok = await copyText(value);
      if (ok) {
        setState("copied");
        timer.current = setTimeout(() => setState("idle"), resetMs);
        return true;
      }
      setState("failed");
      if (fallbackTargetId && typeof document !== "undefined") {
        selectElementText(document.getElementById(fallbackTargetId));
      }
      timer.current = setTimeout(() => setState("idle"), Math.max(resetMs, 4000));
      return false;
    },
    [fallbackTargetId, resetMs],
  );

  return { state, copy };
}

export const COPY_FAILED_HINT = "Copy was blocked by the browser. Select the text and copy it manually.";

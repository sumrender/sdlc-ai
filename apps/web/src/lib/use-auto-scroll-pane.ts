import { useCallback, useEffect, useRef, useState, type DependencyList, type RefObject } from "react";

export interface UseAutoScrollPaneOptions {
  /** Whether auto-scrolling is active (defaults to `true`). */
  enabled?: boolean;
  /** Distance in px from the bottom considered "pinned" (defaults to `24`). */
  thresholdPx?: number;
  /** When this key changes while enabled, re-pins the pane to the bottom. */
  resetKey?: unknown;
}

export interface UseAutoScrollPaneResult {
  paneRef: RefObject<HTMLDivElement | null>;
  pinnedToBottom: boolean;
  handleScroll: () => void;
  jumpToLatest: () => void;
}

/**
 * Manages an auto-scrolling log/chat viewport that stays pinned to the bottom
 * as new content arrives or the container resizes, unpins when the user scrolls
 * up, and exposes a `jumpToLatest` helper to re-pin.
 */
export function useAutoScrollPane(
  deps: DependencyList,
  options: UseAutoScrollPaneOptions = {},
): UseAutoScrollPaneResult {
  const { enabled = true, thresholdPx = 24, resetKey } = options;
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  pinnedRef.current = pinnedToBottom;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (enabled) {
      setPinnedToBottom(true);
    }
  }, [enabled, resetKey]);

  useEffect(() => {
    if (!enabled || !pinnedToBottom) return;
    const el = paneRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, pinnedToBottom, ...deps]);

  useEffect(() => {
    if (!enabled) return;
    const el = paneRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (enabledRef.current && pinnedRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled]);

  const handleScroll = useCallback(() => {
    const el = paneRef.current;
    if (!el) return;
    setPinnedToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < thresholdPx);
  }, [thresholdPx]);

  const jumpToLatest = useCallback(() => {
    const el = paneRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setPinnedToBottom(true);
  }, []);

  return { paneRef, pinnedToBottom, handleScroll, jumpToLatest };
}

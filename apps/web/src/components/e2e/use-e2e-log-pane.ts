import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useCopyToClipboard, type CopyState } from "~/lib/clipboard";
import type { useE2eRunLogs } from "~/lib/e2e-query";

type E2eLogLines = NonNullable<ReturnType<typeof useE2eRunLogs>["data"]>["lines"];

export interface E2eLogPane {
  /** All log lines formatted for display and copying; empty when there are none. */
  text: string;
  preRef: RefObject<HTMLPreElement | null>;
  followTail: boolean;
  toggleFollowTail: () => void;
  copyState: CopyState;
  copyLogs: () => Promise<void>;
}

/** Follow-tail and copy state for the run's log pane, owned by the page so it survives a failed poll. */
export function useE2eLogPane(lines: E2eLogLines | undefined): E2eLogPane {
  const [followTail, setFollowTail] = useState(true);
  const clipboard = useCopyToClipboard();
  const preRef = useRef<HTMLPreElement | null>(null);

  const text = useMemo(
    () =>
      (lines ?? []).map((l) => `${l.at} [${l.stream}]${l.source ? ` (${l.source})` : ""} ${l.line}`).join("\n"),
    [lines],
  );

  useEffect(() => {
    if (!followTail || !preRef.current) return;
    preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [followTail, text]);

  return {
    text,
    preRef,
    followTail,
    toggleFollowTail: () => setFollowTail((prev) => !prev),
    copyState: clipboard.state,
    copyLogs: async () => {
      if (!text) return;
      await clipboard.copy(text);
    },
  };
}

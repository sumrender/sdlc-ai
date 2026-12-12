import { useEffect, useRef, useState } from "react";
import { PreviewLogLineSchema, type PreviewLogLine } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { connectSseStream, probeWith, type StreamProbeResult } from "./event-stream";

/**
 * - `error`: the connection dropped and is being retried with backoff.
 * - `ended`: the server said the preview's logs are complete.
 * - `stopped`: retrying is pointless (signed out, or the preview is gone).
 */
export type PreviewLogStreamState = "idle" | "connecting" | "live" | "ended" | "error" | "stopped";

export function previewLogStreamLabel(state: PreviewLogStreamState): string | null {
  switch (state) {
    case "connecting":
      return "Connecting…";
    case "live":
      return "Live";
    case "ended":
      return "Ended";
    case "error":
      return "Reconnecting…";
    case "stopped":
      return "Disconnected";
    case "idle":
      return null;
  }
}

export interface PreviewLogStreamOptions {
  /** Stream only while the log pane is open and a preview exists. */
  enabled: boolean;
  url: string;
  /** Identity of the preview; lines are dropped when it changes. */
  previewId: string | undefined;
  /**
   * Lightweight authenticated request for the preview behind the stream. It is
   * issued before each reconnect: a 401/403/404, or a resolved `false` (no
   * preview any more), stops the stream instead of reconnecting forever.
   */
  check: () => Promise<boolean>;
  maxLines: number;
}

/** Live preview service logs over SSE with bounded, visibility-aware reconnects. */
export function usePreviewLogStream({ enabled, url, previewId, check, maxLines }: PreviewLogStreamOptions) {
  const { createEventSource } = useApi();
  const [logLines, setLogLines] = useState<PreviewLogLine[]>([]);
  const [streamState, setStreamState] = useState<PreviewLogStreamState>("idle");
  const [attempt, setAttempt] = useState(0);
  // Callers pass an inline closure; reading it through a ref keeps it out of the effect's dependencies.
  const checkRef = useRef(check);
  checkRef.current = check;

  useEffect(() => {
    setLogLines([]);
  }, [previewId]);

  useEffect(() => {
    if (!enabled || !previewId) {
      setStreamState("idle");
      return;
    }

    setLogLines([]);
    setStreamState("connecting");
    let ended = false;

    const probe = async (): Promise<StreamProbeResult> => {
      let exists = false;
      const result = await probeWith(async () => {
        exists = await checkRef.current();
      })();
      return result === "ok" && !exists ? "fatal" : result;
    };

    const dispose = connectSseStream(
      url,
      {
        events: {
          log: (data) => {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(data);
            } catch {
              return;
            }
            const parsed = PreviewLogLineSchema.safeParse(parsedJson);
            if (!parsed.success) return;
            const nextLine = parsed.data;
            setLogLines((prev) => {
              const next = [...prev, nextLine];
              return next.length > maxLines ? next.slice(next.length - maxLines) : next;
            });
          },
          end: () => {
            ended = true;
            setStreamState("ended");
            dispose();
          },
        },
        onOpen: ({ reconnected }) => {
          // The server replays its buffer on every connection.
          if (reconnected) setLogLines([]);
        },
        onStatus: (status) => {
          if (ended) return;
          setStreamState(
            status === "open" ? "live" : status === "reconnecting" ? "error" : status === "closed" ? "stopped" : "connecting",
          );
        },
      },
      { probe, ...(createEventSource ? { createSource: createEventSource } : {}) },
    );

    return dispose;
  }, [enabled, previewId, url, createEventSource, maxLines, attempt]);

  return {
    logLines,
    streamState,
    /** Starts a fresh connection after the stream stopped for good. */
    reconnect: () => setAttempt((n) => n + 1),
  };
}

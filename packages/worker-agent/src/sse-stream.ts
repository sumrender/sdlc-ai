/**
 * Extracts the concatenated `data:` payload from a single SSE frame,
 * ignoring comments (`:...`) and empty lines. Returns `null` if no data lines exist.
 */
export function extractSseFrameData(frame: string): string | null {
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join("\n").trim();
  return joined.length > 0 ? joined : null;
}

export interface ReadSseStreamOptions {
  signal?: AbortSignal;
  isStopping?: () => boolean;
}

/**
 * Reads a Web `ReadableStream<Uint8Array>` containing Server-Sent Events,
 * splits frames on blank lines, and invokes `onData` for every non-empty data frame.
 */
export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  options: ReadSseStreamOptions = {},
): Promise<void> {
  const { signal, isStopping } = options;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted && !isStopping?.()) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const payload = extractSseFrameData(frame);
        if (payload !== null) {
          onData(payload);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

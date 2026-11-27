export type LogCategory = "tools" | "thinking" | "errors" | "output";
export type LogFilter = "all" | LogCategory;

export type LogLineKind =
  | "tool_read"
  | "tool_edit"
  | "tool_write"
  | "tool_shell"
  | "tool_search"
  | "tool_subagent"
  | "tool_other"
  | "thinking"
  | "error"
  | "control"
  | "system"
  | "text";

export interface ClassifiedLogLine {
  kind: LogLineKind;
  category: LogCategory;
  text: string;
  timestamp?: string;
  stream?: "stdout" | "stderr" | "system";
  badge?: string;
}

const LOG_ARTIFACT_PREFIX_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?)\s+\[(stdout|stderr|system)\]\s+(.*)$/;

/**
 * Strips the `<iso> [<stream>] ` prefix written into persisted `run.log` artifacts,
 * returning structured metadata when present.
 */
export function parsePersistedLogLine(rawLine: string): {
  timestamp?: string;
  stream?: "stdout" | "stderr" | "system";
  text: string;
} {
  const match = rawLine.match(LOG_ARTIFACT_PREFIX_RE);
  if (!match) return { text: rawLine };
  const stream = match[2] as "stdout" | "stderr" | "system";
  return {
    timestamp: match[1],
    stream,
    text: match[3] ?? "",
  };
}

/**
 * Classifies a formatted worker log line for semantic styling and category filtering.
 */
export function classifyLogLine(rawLine: string, explicitStream?: "stdout" | "stderr" | "system"): ClassifiedLogLine {
  const parsed = parsePersistedLogLine(rawLine);
  const text = parsed.text;
  const stream = explicitStream ?? parsed.stream;
  const trimmed = text.trim();

  if (trimmed.startsWith("✗") || stream === "stderr" || trimmed.startsWith("[stderr]") || trimmed.startsWith("ERROR:")) {
    return {
      kind: "error",
      category: "errors",
      text,
      timestamp: parsed.timestamp,
      stream,
      badge: "ERR",
    };
  }

  if (trimmed.startsWith("Thinking:")) {
    return {
      kind: "thinking",
      category: "thinking",
      text,
      timestamp: parsed.timestamp,
      stream,
      badge: "THINK",
    };
  }

  if (trimmed.startsWith("[control]")) {
    return {
      kind: "control",
      category: "output",
      text,
      timestamp: parsed.timestamp,
      stream,
      badge: "CTRL",
    };
  }

  if (trimmed.startsWith("Read ")) {
    return { kind: "tool_read", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "READ" };
  }
  if (trimmed.startsWith("Edit ")) {
    return { kind: "tool_edit", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "EDIT" };
  }
  if (trimmed.startsWith("Write ")) {
    return { kind: "tool_write", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "WRITE" };
  }
  if (trimmed.startsWith("$ ")) {
    return { kind: "tool_shell", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "CMD" };
  }
  if (trimmed.startsWith("Glob ") || trimmed.startsWith("Grep ")) {
    return { kind: "tool_search", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "FIND" };
  }
  if (trimmed.startsWith("Subagent:")) {
    return { kind: "tool_subagent", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "AGENT" };
  }
  if (trimmed.startsWith("Tool ")) {
    return { kind: "tool_other", category: "tools", text, timestamp: parsed.timestamp, stream, badge: "TOOL" };
  }

  if (stream === "system" || trimmed.startsWith("[harness]") || trimmed.startsWith("[fake-worker]")) {
    return { kind: "system", category: "output", text, timestamp: parsed.timestamp, stream };
  }

  return { kind: "text", category: "output", text, timestamp: parsed.timestamp, stream };
}

export function matchesLogFilter(classified: ClassifiedLogLine, filter: LogFilter): boolean {
  return filter === "all" || classified.category === filter;
}

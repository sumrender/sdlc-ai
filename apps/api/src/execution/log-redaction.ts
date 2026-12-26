/** Stands in for log lines that cannot be redacted because the secret values are unavailable. */
export function withheldLinesNotice(count: number): string {
  return `[${count} log line${count === 1 ? "" : "s"} withheld: secret redaction is unavailable]`;
}

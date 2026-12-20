import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export const DEFAULT_OUTPUT_TAIL_CHARS = 8 * 1024;

/**
 * Continuously drains a child process output stream and keeps only the last
 * `maxChars` characters. Draining matters for long-lived children such as
 * `opencode serve`: an unread pipe fills up (~64KB) and blocks the child's
 * writes, which deadlocks the server.
 */
export class OutputTail {
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");

  constructor(private readonly maxChars: number = DEFAULT_OUTPUT_TAIL_CHARS) {}

  /** Attaches a draining `data` listener to `stream` (a no-op for `null`). */
  attach(stream: Readable | null | undefined): this {
    if (!stream) return this;
    stream.on("data", (chunk: Buffer | string) => {
      this.push(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
    });
    // A read error on the pipe must not crash the daemon; the tail is diagnostic only.
    stream.on("error", () => undefined);
    return this;
  }

  push(text: string): void {
    if (!text) return;
    const next = this.buffer + text;
    this.buffer = next.length > this.maxChars ? next.slice(next.length - this.maxChars) : next;
  }

  text(): string {
    return this.buffer;
  }
}

import type { RunSpec } from "@sdlc-ai/shared";
import type { LogBatcher } from "../client.js";
import type { RunControlMonitor } from "../control.js";

export type RunControlCommandInput = Parameters<RunControlMonitor["pushCommand"]>[0];

export interface ActiveRunEntry {
  runId: string;
  runKind: RunSpec["runKind"];
  controller: AbortController;
  control: RunControlMonitor;
  /** Null until the RunSpec is loaded. */
  batcher: LogBatcher | null;
  /** Control commands received before the RunSpec was loaded, replayed into the real monitor. */
  earlyCommands: RunControlCommandInput[];
  donePromise: Promise<void>;
}

/** Tracks which runs hold a slot in this sandbox and which ones already finished. */
export class RunRegistry {
  private readonly active = new Map<string, ActiveRunEntry>();
  private readonly completed = new Set<string>();

  get activeCount(): number {
    return this.active.size;
  }

  activeRunIds(): string[] {
    return [...this.active.keys()];
  }

  get(runId: string): ActiveRunEntry | undefined {
    return this.active.get(runId);
  }

  isActive(entry: ActiveRunEntry): boolean {
    return this.active.get(entry.runId) === entry;
  }

  isActiveOrCompleted(runId: string): boolean {
    return this.active.has(runId) || this.completed.has(runId);
  }

  add(entry: ActiveRunEntry): void {
    this.active.set(entry.runId, entry);
  }

  remove(entry: ActiveRunEntry): void {
    if (this.isActive(entry)) this.active.delete(entry.runId);
  }

  /** Remembers a finished run so a redelivered START_RUN does not execute it again. */
  markCompleted(runId: string): void {
    this.completed.add(runId);
  }

  /** Aborts every active preview except `exceptRunId` and waits for them to unwind. */
  async stopPreviews(exceptRunId: string): Promise<void> {
    const previews = [...this.active.values()].filter((r) => r.runKind === "PREVIEW" && r.runId !== exceptRunId);
    for (const preview of previews) {
      preview.batcher?.push("Stopping active preview before workspace stage transition", "system");
      preview.controller.abort(new Error("Superseded by workspace stage"));
    }
    if (previews.length > 0) {
      await Promise.all(previews.map((p) => p.donePromise.catch(() => undefined)));
    }
  }

  /** Cancels every active run and waits for them to unwind. */
  async cancelAll(reason: string): Promise<void> {
    for (const run of this.active.values()) {
      run.control.pushCommand({ kind: "CANCEL", message: reason });
      if (!run.controller.signal.aborted) {
        run.controller.abort(new Error(reason));
      }
    }
    if (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()].map((r) => r.donePromise));
    }
  }
}

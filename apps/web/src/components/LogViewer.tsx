import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import type { ArtifactDto } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useApi } from "~/lib/api-context";
import { classifyLogLine, matchesLogFilter, type LogFilter, type LogLineKind } from "~/lib/log-format";
import { formatBytes, formatDateTime, safeAppUrl } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

const FILTERS: ReadonlyArray<{ id: LogFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "thinking", label: "Thinking" },
  { id: "errors", label: "Errors" },
  { id: "output", label: "Output" },
];

export const LINE_STYLE: Record<LogLineKind, string> = {
  tool_read: "text-slate-700",
  tool_edit: "text-emerald-700 font-medium",
  tool_write: "text-emerald-700 font-medium",
  tool_shell: "text-indigo-700",
  tool_search: "text-sky-700",
  tool_subagent: "text-purple-700",
  tool_other: "text-slate-700",
  thinking: "text-amber-800/80 italic",
  error: "text-red-600 font-medium",
  control: "text-blue-700 font-medium",
  system: "text-muted-foreground",
  text: "text-foreground",
};

export interface LogViewerProps {
  taskId: string;
  artifact: ArtifactDto | null;
  /** Shown above the log: which run produced it. */
  subtitle?: string;
  onClose: () => void;
}

/** Opens the full LOG Artifact of a past Agent Run or Test Run. */
export function LogViewer({ taskId, artifact, subtitle, onClose }: LogViewerProps) {
  const { client } = useApi();
  const [filter, setFilter] = useState<LogFilter>("all");
  const content = useQuery({
    queryKey: ["artifact-text", taskId, artifact?.id],
    queryFn: () => client.fetchArtifactText(taskId, artifact!.id),
    enabled: artifact !== null,
    staleTime: Infinity,
  });

  const classifiedLines = useMemo(() => {
    if (!content.data) return [];
    return content.data
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => classifyLogLine(line));
  }, [content.data]);

  const visibleLines = useMemo(
    () => classifiedLines.filter((line) => matchesLogFilter(line, filter)),
    [classifiedLines, filter],
  );

  return (
    <Dialog open={artifact !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] max-w-4xl flex-col gap-3">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm">{artifact?.name}</DialogTitle>
          <DialogDescription>
            {subtitle ? `${subtitle} · ` : ""}
            {artifact ? `${formatDateTime(artifact.createdAt)} · ${formatBytes(artifact.sizeBytes)}` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter log lines">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              aria-pressed={filter === f.id}
              className={cn(
                "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                filter === f.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-secondary/50 text-muted-foreground hover:text-foreground",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        <pre
          className="min-h-40 flex-1 overflow-auto rounded-lg border border-border bg-secondary/40 p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-words"
          aria-busy={content.isPending}
        >
          {content.isPending && "Loading log…"}
          {content.isError && <span className="text-red-600">Could not load the log: {content.error.message}</span>}
          {content.data !== undefined &&
            (content.data.length === 0 ? (
              <span className="text-muted-foreground">(empty log)</span>
            ) : visibleLines.length === 0 ? (
              <span className="text-muted-foreground">No lines match filter “{filter}”.</span>
            ) : (
              visibleLines.map((item, idx) => (
                <div key={idx} className={cn("flex gap-2", LINE_STYLE[item.kind])}>
                  {item.timestamp && (
                    <span className="shrink-0 select-none text-muted-foreground/70">
                      {new Date(item.timestamp).toLocaleTimeString(undefined, { hour12: false })}
                    </span>
                  )}
                  {item.badge && (
                    <span className="mt-0.5 h-4 shrink-0 rounded bg-muted px-1 text-[10px] font-semibold leading-4 text-muted-foreground">
                      {item.badge}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">{item.text}</span>
                </div>
              ))
            ))}
        </pre>
        {artifact &&
          (() => {
            const downloadUrl = safeAppUrl(client.artifactContentUrl(taskId, artifact.id));
            if (!downloadUrl) return null;
            return (
              <div className="flex justify-end">
                <Button asChild variant="outline" size="sm">
                  <a
                    href={`${downloadUrl}${downloadUrl.includes("?") ? "&download=1" : "?download=1"}`}
                    download={artifact.name.split("/").pop() || artifact.name}
                  >
                    <Download /> Download
                  </a>
                </Button>
              </div>
            );
          })()}
      </DialogContent>
    </Dialog>
  );
}

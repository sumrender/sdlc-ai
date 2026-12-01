import { Download, ExternalLink } from "lucide-react";
import type { ArtifactDto } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useApi } from "~/lib/api-context";
import { formatBytes, formatDateTime, safeAppUrl } from "~/lib/task-detail";

export interface ArtifactViewerProps {
  taskId: string;
  artifact: ArtifactDto | null;
  onClose: () => void;
}

const isHtml = (a: ArtifactDto) => /\.html?$/i.test(a.name);

/**
 * The path of a Playwright-report Artifact within the copied report directory,
 * or null if it is not part of one.
 */
export function reportRelativePath(name: string): string | null {
  const segments = name.split("/");
  const reportIndex = segments.lastIndexOf("playwright-report");
  if (reportIndex === -1 || reportIndex === segments.length - 1) return null;
  return segments.slice(reportIndex + 1).join("/");
}

/** Opens a Test Run Artifact: the HTML report in a frame, screenshots and videos inline, anything else as a download. */
export function ArtifactViewer({ taskId, artifact, onClose }: ArtifactViewerProps) {
  const { client } = useApi();
  const url = artifact ? safeAppUrl(client.artifactContentUrl(taskId, artifact.id)) : null;
  const reportPath = artifact && artifact.type === "REPORT" && isHtml(artifact) ? reportRelativePath(artifact.name) : null;
  const frameUrl =
    artifact && artifact.testRunId && reportPath !== null
      ? safeAppUrl(client.testRunReportUrl(taskId, artifact.testRunId, reportPath))
      : url;

  return (
    <Dialog open={artifact !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[90vh] max-w-5xl flex-col gap-3">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm">{artifact?.name}</DialogTitle>
          <DialogDescription>
            {artifact ? `${artifact.type} · ${artifact.storageKey} · ${formatDateTime(artifact.createdAt)} · ${formatBytes(artifact.sizeBytes)}` : ""}
          </DialogDescription>
        </DialogHeader>
        {artifact && (
          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-secondary/40">
            {artifact.type === "SCREENSHOT" && url ? (
              <img src={url} alt={artifact.name} className="mx-auto max-h-[65vh] object-contain" />
            ) : artifact.type === "VIDEO" && url ? (
              <video src={url} controls className="mx-auto max-h-[65vh]" />
            ) : artifact.type === "REPORT" && isHtml(artifact) && frameUrl ? (
              <iframe src={frameUrl} title={artifact.name} className="h-[65vh] w-full bg-white" sandbox="allow-scripts allow-same-origin" />
            ) : (
              <p className="p-6 text-sm text-muted-foreground">This Artifact has no inline preview. Download it to inspect.</p>
            )}
          </div>
        )}
        {artifact && (frameUrl || url) && (
          <div className="flex justify-end gap-2">
            {frameUrl && (
              <Button asChild variant="outline" size="sm">
                <a href={frameUrl} target="_blank" rel="noreferrer">
                  <ExternalLink /> Open in new tab
                </a>
              </Button>
            )}
            {url && (
              <Button asChild variant="outline" size="sm">
                <a href={`${url}?download=1`} download={artifact.name.split("/").pop()}>
                  <Download /> Download
                </a>
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

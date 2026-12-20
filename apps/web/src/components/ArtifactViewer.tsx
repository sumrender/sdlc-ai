import { Download, ExternalLink } from "lucide-react";
import type { ArtifactType } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useApi } from "~/lib/api-context";
import { formatBytes, formatDateTime, safeAppUrl } from "~/lib/task-detail";

export interface ViewableArtifact {
  id: string;
  type: ArtifactType;
  name: string;
  storageKey: string;
  sizeBytes: number | null;
  createdAt: string;
  testRunId?: string | null;
}

export interface ArtifactViewerProps {
  taskId?: string;
  e2eRunId?: string;
  artifact: ViewableArtifact | null;
  onClose: () => void;
}

const isHtml = (a: ViewableArtifact) => /\.html?$/i.test(a.name);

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

/** Opens a Test Run or Standalone E2E Artifact: the HTML report in a frame, screenshots and videos inline, anything else as a download. */
export function ArtifactViewer({ taskId, e2eRunId, artifact, onClose }: ArtifactViewerProps) {
  const { client } = useApi();
  const url = artifact
    ? safeAppUrl(
        e2eRunId
          ? client.e2eRunArtifactContentUrl(e2eRunId, artifact.id)
          : taskId
            ? client.artifactContentUrl(taskId, artifact.id)
            : "",
      )
    : null;
  const reportPath = artifact && artifact.type === "REPORT" && isHtml(artifact) ? reportRelativePath(artifact.name) : null;
  const frameUrl = (() => {
    if (!artifact) return null;
    if (e2eRunId && reportPath !== null) {
      const idx = artifact.name.lastIndexOf("playwright-report/");
      const prefix = idx > 0 ? artifact.name.slice(0, idx) : "";
      return safeAppUrl(client.e2eRunReportUrl(e2eRunId, `${prefix}playwright-report/${reportPath}`));
    }
    if (taskId && artifact.testRunId && reportPath !== null) {
      return safeAppUrl(client.testRunReportUrl(taskId, artifact.testRunId, reportPath));
    }
    return url;
  })();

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
              <iframe src={frameUrl} title={artifact.name} className="h-[65vh] w-full bg-white" sandbox="allow-scripts" />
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
                <a
                  href={`${url}${url.includes("?") ? "&download=1" : "?download=1"}`}
                  download={artifact.name.split("/").pop()}
                >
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

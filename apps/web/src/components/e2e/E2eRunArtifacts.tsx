import { Eye, FileVideo } from "lucide-react";
import type { E2eRunArtifactDto } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { formatBytes } from "~/lib/task-detail";

export interface E2eRunArtifactsProps {
  artifacts: readonly E2eRunArtifactDto[];
  isActive: boolean;
  onInspect: (artifact: E2eRunArtifactDto) => void;
}

export function E2eRunArtifacts({ artifacts, isActive, onInspect }: E2eRunArtifactsProps) {
  return (
    <Section
      title="Captured Artifacts (Reports, Videos, Traces & Logs)"
      aside={<span className="text-xs text-muted-foreground">{artifacts.length} file(s)</span>}
    >
      {artifacts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {isActive ? "Waiting for suite completion to upload artifacts…" : "No artifacts were recorded for this run."}
        </p>
      ) : (
        <div className="divide-y divide-border/60">
          {artifacts.map((art) => (
            <div key={art.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <Badge variant={art.type === "VIDEO" ? "info" : art.type === "TRACE" ? "warning" : "secondary"}>
                  {art.type}
                </Badge>
                <span className="truncate font-mono text-xs">{art.name}</span>
                <span className="text-xs text-muted-foreground">{formatBytes(art.sizeBytes)}</span>
              </div>
              <Button variant="outline" size="sm" onClick={() => onInspect(art)}>
                {art.type === "VIDEO" ? <FileVideo className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                Inspect
              </Button>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

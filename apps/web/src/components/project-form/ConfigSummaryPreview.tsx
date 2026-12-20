import { ArrowRight } from "lucide-react";
import type { ProjectConfigV3 } from "@sdlc-ai/shared";
import { STAGE_KIND_BADGE } from "~/components/KanbanColumn";
import { Badge } from "~/components/ui/badge";

export function ConfigSummaryPreview({ config }: { config: ProjectConfigV3 }) {
  return (
    <div
      data-testid="project-config-preview"
      className="flex flex-col gap-3 rounded-lg border border-border bg-secondary/30 p-3 text-xs"
    >
      <div>
        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Pipeline ({config.pipeline.length} stages)
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {config.pipeline.map((stage, idx) => (
            <div key={stage.id} className="flex items-center gap-1.5">
              {idx > 0 && <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden />}
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1">
                <span className="font-medium">{stage.name}</span>
                <span className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {STAGE_KIND_BADGE[stage.kind]}
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Components ({config.components.length})
          </p>
          <div className="flex flex-wrap gap-1.5">
            {config.components.map((c) => (
              <span key={c.id} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1">
                <span className="font-mono font-medium">{c.id}</span>
                <span className="text-muted-foreground">({c.dir})</span>
                {c.dependsOn.length > 0 && (
                  <span className="font-mono text-[10px] text-blue-700">→ {c.dependsOn.join(", ")}</span>
                )}
                {c.verify && <Badge variant="info" className="px-1 py-0 text-[9px]">verify</Badge>}
              </span>
            ))}
          </div>
        </div>

        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Sidecars &amp; Deploy Targets
          </p>
          <div className="flex flex-wrap gap-1.5">
            {config.runtime.sidecars.map((s) => (
              <Badge key={s.name} variant="secondary" className="font-mono text-[10px]">
                sidecar:{s.name} ({s.image})
              </Badge>
            ))}
            {config.deployTargets.map((dt) => (
              <Badge key={dt.id} variant="outline" className="font-mono text-[10px]">
                deploy:{dt.id} ({dt.provider})
              </Badge>
            ))}
            {config.runtime.sidecars.length === 0 && config.deployTargets.length === 0 && (
              <span className="text-muted-foreground">None configured</span>
            )}
          </div>
        </div>

        <div className="sm:col-span-2">
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Container Image, Toolchains &amp; Preflight
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="font-mono text-[10px]">
              Container image: {config.runtime.image}
            </Badge>
            {Object.entries(config.runtime.toolchains ?? {}).map(([name, version]) => (
              <Badge key={name} variant="secondary" className="font-mono text-[10px]">
                mise:{name}@{version}
              </Badge>
            ))}
            {(config.runtime.requireBins ?? []).map((bin) => (
              <Badge key={bin} variant="info" className="font-mono text-[10px]">
                bin:{bin}
              </Badge>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

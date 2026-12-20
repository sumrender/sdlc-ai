import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { STAGE_KIND_BADGE } from "~/components/KanbanColumn";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { CommandSpecList } from "./shared";

export function PipelineSection({ config }: { config: ProjectConfigV3 }) {
  return (
    <Section title="Pipeline" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.pipeline.length} stages</span>}>
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {config.pipeline.map((stage, idx) => (
          <li key={stage.id} className="flex flex-col gap-1.5 rounded-lg border border-border p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">
                {idx + 1}. {stage.name}
              </span>
              <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {STAGE_KIND_BADGE[stage.kind]}
              </span>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">id: {stage.id}</span>
            <span className="text-muted-foreground">{describeStage(stage)}</span>
            <StageDetails stage={stage} config={config} />
          </li>
        ))}
      </ol>
    </Section>
  );
}

export function describeStage(stage: StageConfig): string {
  switch (stage.kind) {
    case "PLANNING":
      return stage.requireApproval ? "Requires human plan approval" : "Auto-advances after planning";
    case "DEVELOPMENT":
      return `Max check fix loops: ${stage.maxCheckFixLoops}`;
    case "VERIFY_COMPONENT":
      return `Component: ${stage.componentId} · on failure: ${stage.onFailure}`;
    case "COMMAND_GATE":
      return `${stage.commands.length} command(s) · on failure: ${stage.onFailure}`;
    case "GITHUB_CHECKS":
      return `PR checks · on failure: ${stage.onFailure} · timeout: ${stage.timeoutSec}s`;
    case "AGENT_REVIEW":
      return `Reviewers: ${stage.reviewerIds.join(", ")} · on reject: ${stage.onReject}`;
    case "HUMAN_REVIEW":
      return stage.allowMerge ? "Allows Approve & Merge" : "Approval gate (no auto-merge)";
    case "DEPLOY":
      return `Targets: ${stage.deployTargetIds.join(", ")}`;
  }
}

export function StageDetails({ stage, config }: { stage: StageConfig; config: ProjectConfigV3 }) {
  switch (stage.kind) {
    case "COMMAND_GATE":
      return <CommandSpecList label="Commands" specs={stage.commands} />;
    case "GITHUB_CHECKS":
      return (
        <div className="mt-0.5 flex flex-wrap gap-1">
          {stage.include.length === 0 ? (
            <Badge variant="secondary" className="font-mono text-[10px]">
              include: all
            </Badge>
          ) : (
            stage.include.map((pat) => (
              <Badge key={`inc-${pat}`} variant="info" className="font-mono text-[10px]">
                include: {pat}
              </Badge>
            ))
          )}
          {stage.exclude.map((pat) => (
            <Badge key={`exc-${pat}`} variant="outline" className="font-mono text-[10px]">
              exclude: {pat}
            </Badge>
          ))}
          {stage.requireAtLeastOne && (
            <Badge variant="secondary" className="text-[10px]">
              require ≥ 1
            </Badge>
          )}
        </div>
      );
    case "VERIFY_COMPONENT": {
      const comp = config.components.find((c) => c.id === stage.componentId);
      if (!comp?.verify) return null;
      return (
        <div className="mt-0.5 flex flex-col gap-1">
          <CommandSpecList label="Verify tests" specs={comp.verify.tests} />
          {comp.verify.processes.length > 0 && (
            <p className="text-[11px] text-muted-foreground">
              Processes: {comp.verify.processes.map((p) => p.name).join(", ")}
            </p>
          )}
        </div>
      );
    }
    case "AGENT_REVIEW": {
      return (
        <div className="mt-0.5 flex flex-wrap gap-1">
          {stage.reviewerIds.map((reviewerId) => {
            const name = config.reviewers.find((r) => r.id === reviewerId)?.name ?? reviewerId;
            return (
              <Badge key={reviewerId} variant="secondary" className="text-[10px]">
                {name}
              </Badge>
            );
          })}
        </div>
      );
    }
    default:
      return null;
  }
}

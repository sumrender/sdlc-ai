import type { ProjectConfigV3, ReviewerConfig } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";

/** Renders nothing when no reviewers are configured. */
export function ReviewersSection({ config }: { config: ProjectConfigV3 }) {
  if (config.reviewers.length === 0) return null;
  return (
    <Section title="Reviewers" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.reviewers.length} configured</span>}>
      <div className="grid gap-3 md:grid-cols-3">
        {config.reviewers.map((reviewer) => (
          <ReviewerCard key={reviewer.id} reviewer={reviewer} />
        ))}
      </div>
    </Section>
  );
}

export function ReviewerCard({ reviewer }: { reviewer: ReviewerConfig }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">
          {reviewer.name}{" "}
          <span className="font-mono font-normal text-muted-foreground">({reviewer.id})</span>
        </span>
        {reviewer.preset && (
          <Badge variant="secondary" className="font-mono text-[10px]">
            {reviewer.preset}
          </Badge>
        )}
      </div>
      <p className="font-mono text-[11px] text-muted-foreground">
        appliesTo: {Array.isArray(reviewer.appliesTo) ? reviewer.appliesTo.join(", ") : reviewer.appliesTo}
      </p>
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        {reviewer.checklist.map((item) => (
          <li key={`${reviewer.id}:${item}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

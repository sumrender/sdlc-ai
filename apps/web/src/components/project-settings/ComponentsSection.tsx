import type { Component, ProjectConfigV3 } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { CommandSpecList } from "./shared";

export function ComponentsSection({ config }: { config: ProjectConfigV3 }) {
  return (
    <Section title="Components" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.components.length} configured</span>}>
      <div className="grid gap-3 md:grid-cols-2">
        {config.components.map((component) => (
          <ComponentCard key={component.id} component={component} />
        ))}
      </div>
    </Section>
  );
}

export function ComponentCard({ component }: { component: Component }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">
          {component.name} <span className="ml-1 font-mono font-normal text-muted-foreground">({component.id})</span>
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">dir: {component.dir}</span>
      </div>
      <p className="font-mono text-[11px] text-muted-foreground">paths: {component.paths.join(", ")}</p>
      {component.dependsOn.length > 0 && (
        <p className="font-mono text-[11px] text-blue-700">dependsOn: {component.dependsOn.join(", ")}</p>
      )}
      <CommandSpecList label="Setup" specs={component.setup} />
      <CommandSpecList label="Checks" specs={component.checks} />
      <CommandSpecList label="Unit tests" specs={component.unitTests} />
      {component.envFiles.length > 0 && (
        <div>
          <span className="text-[11px] font-medium text-muted-foreground">Env files:</span>
          <div className="mt-0.5 flex flex-wrap gap-1">
            {component.envFiles.map((ef) => (
              <Badge key={ef.path} variant="outline" className="font-mono text-[10px]">
                {ef.path}
              </Badge>
            ))}
          </div>
        </div>
      )}
      {component.verify && (
        <div className="rounded bg-secondary/40 p-2">
          <p className="font-medium">
            Verify ({component.verify.runner}) · {component.verify.tests.map((t) => t.command).join(", ")}
          </p>
          {component.verify.processes.length > 0 && (
            <p className="mt-0.5 text-muted-foreground">
              Processes: {component.verify.processes.map((p) => p.name).join(", ")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

import { Link } from "@tanstack/react-router";
import type { ProjectSettings } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { resolveStageName } from "~/lib/task-detail";
import { Row } from "./shared";

export function RuntimeAgentSection({ settings }: { settings: ProjectSettings }) {
  const config = settings.project.config;
  return (
    <Section title="Runtime & Agent">
      <dl className="grid gap-y-2.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
        <Row label="Developer model">
          <span className="font-mono text-xs">{config.agent.models.developer}</span>
        </Row>
        <Row label="Fast model">
          <span className="font-mono text-xs">{config.agent.models.fast}</span>
        </Row>
        <Row label="Container image">
          <span className="font-mono text-xs">{config.runtime.image}</span>
        </Row>
        <Row label="SDLC runtime">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              {settings.sandboxImageStatus.ok ? <Badge variant="success">Up to date</Badge> : <Badge variant="warning">Stale</Badge>}
            </div>
            {settings.sandboxImageStatus.warning && <p className="text-xs text-amber-700">{settings.sandboxImageStatus.warning}</p>}
          </div>
        </Row>
        <Row label="Toolchains">
          {Object.keys(config.runtime.toolchains ?? {}).length === 0 ? (
            <span className="text-muted-foreground">None</span>
          ) : (
            <div className="flex flex-wrap gap-1">
              {Object.entries(config.runtime.toolchains ?? {}).map(([name, version]) => (
                <Badge key={name} variant="secondary" className="font-mono text-[10px]">
                  {name}@{version}
                </Badge>
              ))}
            </div>
          )}
        </Row>
        <Row label="Required bins">
          {(config.runtime.requireBins ?? []).length === 0 ? (
            <span className="text-muted-foreground">None</span>
          ) : (
            <div className="flex flex-wrap gap-1">
              {(config.runtime.requireBins ?? []).map((bin) => (
                <Badge key={bin} variant="outline" className="font-mono text-[10px]">
                  {bin}
                </Badge>
              ))}
            </div>
          )}
        </Row>
        <Row label="Resources">
          <span className="font-mono text-xs">
            {config.runtime.resources.cpu} vCPU · {config.runtime.resources.memoryMb} MB
          </span>
        </Row>
        <Row label="Sidecars">
          {config.runtime.sidecars.length === 0 ? (
            <span className="text-muted-foreground">None</span>
          ) : (
            <div className="flex flex-wrap gap-1">
              {config.runtime.sidecars.map((s) => (
                <Badge key={s.name} variant="secondary" className="font-mono text-[10px]">
                  {s.name} ({s.image})
                </Badge>
              ))}
            </div>
          )}
        </Row>
        {config.runtime.globalSetup.length > 0 && (
          <Row label="Global setup">
            <ul className="flex flex-col gap-1">
              {config.runtime.globalSetup.map((cmd) => (
                <li key={`${cmd.name}:${cmd.command}`} className="overflow-x-auto rounded bg-secondary px-2 py-0.5 font-mono text-[11px]">
                  $ {cmd.command}
                </li>
              ))}
            </ul>
          </Row>
        )}
        <Row label="Integrations">
          {settings.fakes ? <Badge variant="warning">Fakes (no Docker, GitHub, or deploy providers)</Badge> : <Badge variant="success">Live</Badge>}
        </Row>
        <Row label="Active Tasks">
          {settings.activeTasks.length > 0 ? (
            <ul className="flex flex-col gap-1">
              <li className="text-xs text-muted-foreground">
                {settings.activeTaskCount} of {settings.maxConcurrentTasks} project slots ({settings.orgActiveTaskCount} of{" "}
                {settings.maxOrgConcurrentTasks} org-wide)
              </li>
              {settings.activeTasks.map((t) => (
                <li key={t.id}>
                  <Link to="/tasks/$id" params={{ id: t.id }} className="text-blue-700 hover:underline">
                    {t.title}{" "}
                    <span className="text-xs text-muted-foreground">in {resolveStageName(t.stageId, t.stageKind, config)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">
              None for this project ({settings.orgActiveTaskCount} of {settings.maxOrgConcurrentTasks} org-wide).
            </span>
          )}
        </Row>
      </dl>
    </Section>
  );
}

import type { ProjectSettings } from "@sdlc-ai/shared";
import { useProjectGitHubWorkflows } from "~/lib/settings-query";
import { Section } from "~/components/Section";
import { ComponentsSection } from "./ComponentsSection";
import { ConcurrencyEditor } from "./ConcurrencyEditor";
import { DangerZoneSection } from "./DangerZoneSection";
import { DeployTargetsSection } from "./DeployTargetsSection";
import { GitHubConnectionSection } from "./GitHubConnectionSection";
import { GitHubWorkflowsSection } from "./GitHubWorkflowsSection";
import { McpServersSection } from "./McpServersSection";
import { PipelineSection } from "./PipelineSection";
import { ProjectOverviewSection } from "./ProjectOverviewSection";
import { ProjectSecretsOverview } from "./ProjectSecretsOverview";
import { ReviewersSection } from "./ReviewersSection";
import { RuntimeAgentSection } from "./RuntimeAgentSection";

const SETTINGS_JUMP_SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "secrets", label: "Secrets" },
  { id: "concurrency", label: "Concurrency" },
  { id: "workflows", label: "Workflows" },
  { id: "mcp", label: "MCP" },
  { id: "danger-zone", label: "Danger Zone" },
] as const;

/** Read-only project settings: a sticky jump nav plus one section per settings area. */
export function SettingsView({
  settings,
  onEditSecrets,
  onArchive,
  archiving,
  archiveError,
  onOpenDelete,
}: {
  settings: ProjectSettings;
  onEditSecrets: () => void;
  onArchive: () => void;
  archiving: boolean;
  archiveError: string | null;
  onOpenDelete: () => void;
}) {
  const { project, github, secrets, orgSecrets } = settings;
  const config = project.config;
  const savedSecretNames = new Set([...secrets.map((s) => s.name), ...orgSecrets.map((s) => s.name)]);
  const workflowsQuery = useProjectGitHubWorkflows(project.id, github.ok);

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <nav
        aria-label="Settings sections"
        data-testid="settings-jump-nav"
        className="sticky top-14 z-20 flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background/95 px-2.5 py-1.5 text-xs backdrop-blur supports-[backdrop-filter]:bg-background/80 lg:col-span-2"
      >
        {SETTINGS_JUMP_SECTIONS.map((sec) => (
          <a
            key={sec.id}
            href={`#${sec.id}`}
            className="rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {sec.label}
          </a>
        ))}
      </nav>

      <ProjectOverviewSection settings={settings} />

      <GitHubConnectionSection settings={settings} />

      <PipelineSection config={config} />

      <GitHubWorkflowsSection
        githubOk={github.ok}
        pipeline={config.pipeline}
        workflows={workflowsQuery.data?.workflows ?? []}
        error={workflowsQuery.data?.error ?? (workflowsQuery.isError ? workflowsQuery.error.message : null)}
        isPending={workflowsQuery.isPending}
        isFetching={workflowsQuery.isFetching}
        onRefresh={() => void workflowsQuery.refetch()}
      />

      <McpServersSection
        projectId={project.id}
        servers={config.agent.mcpServers}
        savedSecretNames={savedSecretNames}
        onEditSecrets={onEditSecrets}
      />

      <ComponentsSection config={config} />

      <ReviewersSection config={config} />

      <DeployTargetsSection config={config} />

      <Section id="concurrency" title="Concurrency" className="scroll-mt-28" aside={<span className="text-xs text-muted-foreground">Starts are blocked at the limit</span>}>
        <ConcurrencyEditor key={project.id} settings={settings} />
      </Section>

      <RuntimeAgentSection settings={settings} />

      <ProjectSecretsOverview settings={settings} onEditSecrets={onEditSecrets} />

      <DangerZoneSection
        archived={project.archivedAt !== null}
        onArchive={onArchive}
        archiving={archiving}
        archiveError={archiveError}
        onOpenDelete={onOpenDelete}
      />
    </div>
  );
}

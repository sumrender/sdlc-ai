import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  Pencil,
  Plug,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  MAX_CONCURRENT_TASKS_LIMIT,
  extractSecretRefs,
  matchesCheckFilter,
  type CommandSpec,
  type Component,
  type DeployProviderKind,
  type GitHubWorkflowSummary,
  type McpServerConfig,
  type McpServerTestResult,
  type ProjectConfigV3,
  type ProjectSettings,
  type ReviewerConfig,
  type StageConfig,
  type UpdateProjectInputRaw,
} from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { DeleteProjectDialog } from "~/components/DeleteProjectDialog";
import { STAGE_KIND_BADGE } from "~/components/KanbanColumn";
import { ProjectForm } from "~/components/ProjectForm";
import { ProjectNavTabs } from "~/components/ProjectNavTabs";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useApi } from "~/lib/api-context";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import {
  useArchiveProject,
  useProjectGitHubWorkflows,
  useProjectSettings,
  useRestoreProject,
  useUpdateMaxConcurrentTasks,
  useUpdateProject,
} from "~/lib/settings-query";
import { formatDateTime, resolveStageName, safeHttpUrl } from "~/lib/task-detail";
import { cn } from "~/lib/utils";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

export const Route = createFileRoute("/projects/$slug/settings")({
  validateSearch: (search: Record<string, unknown>): { action?: string } => ({
    action: typeof search.action === "string" ? search.action : undefined,
  }),
  component: ProjectSettingsPage,
});

const PROVIDER_LABEL: Record<DeployProviderKind, string> = {
  "cloudflare-worker": "Cloudflare Worker",
  render: "Render",
  "github-actions": "GitHub Actions",
  "http-health": "HTTP Health",
};

const SETTINGS_JUMP_SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "secrets", label: "Secrets" },
  { id: "concurrency", label: "Concurrency" },
  { id: "workflows", label: "Workflows" },
  { id: "mcp", label: "MCP" },
  { id: "danger-zone", label: "Danger Zone" },
] as const;

function ProjectSettingsPage() {
  const { slug } = Route.useParams();
  const { action } = Route.useSearch();
  const navigate = useNavigate();
  const query = useProjectSettings(slug);
  const [editing, setEditing] = useState(action === "edit-secrets");
  const [saving, setSaving] = useState(false);
  const [unsavedSecret, setUnsavedSecret] = useState(false);
  const [discardRequest, setDiscardRequest] = useState<ConfirmRequest | null>(null);

  const exitEditMode = () => {
    setUnsavedSecret(false);
    setEditing(false);
    if (action) {
      void navigate({
        to: "/projects/$slug/settings",
        params: { slug },
        search: {},
        replace: true,
      });
    }
  };

  const enterEditSecrets = () => {
    setEditing(true);
    if (typeof window !== "undefined") {
      requestAnimationFrame(() => {
        document.getElementById("secrets")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  };

  useEffect(() => {
    setEditing(action === "edit-secrets");
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
    }
  }, [slug, action]);

  useEffect(() => {
    if (!query.data || typeof window === "undefined") return;
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    const el = document.getElementById(hash);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [query.data, editing]);

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Link to="/projects/$slug" params={{ slug }} className="hover:text-foreground hover:underline">
              {query.data?.project.name ?? slug}
            </Link>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">Settings</span>
          </nav>
          <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">Settings</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            Project settings, pipeline stages, components, deploy targets, and encrypted secrets.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {query.data && (
            <Button
              variant={editing ? "secondary" : "default"}
              size="sm"
              disabled={editing && saving}
              onClick={() => {
                if (editing && unsavedSecret) {
                  setDiscardRequest({
                    title: "Discard unsaved secret?",
                    description:
                      "A secret name or value is typed in but has not been saved. Leaving edit mode discards it.",
                    confirmLabel: "Discard and leave",
                    run: async () => {
                      exitEditMode();
                    },
                  });
                  return;
                }
                if (editing) {
                  exitEditMode();
                } else {
                  setEditing(true);
                }
              }}
            >
              {editing ? (
                <>
                  <X aria-hidden /> Cancel editing
                </>
              ) : (
                <>
                  <Pencil aria-hidden /> Edit Project
                </>
              )}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCw className={cn(query.isFetching && "animate-spin")} aria-hidden /> Refresh
          </Button>
        </div>
      </header>
      <ProjectNavTabs slug={slug} active="settings" />

      {query.isPending && (
        <div role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          <span>Loading project settings…</span>
        </div>
      )}
      {query.isError && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Could not read the Project: {query.error.message}
        </p>
      )}
      {query.data && (
        <SettingsContent
          key={query.data.project.id}
          settings={query.data}
          editing={editing}
          onDoneEditing={exitEditMode}
          onEditSecrets={enterEditSecrets}
          onSavingChange={setSaving}
          onUnsavedSecretChange={setUnsavedSecret}
        />
      )}
      <ConfirmDialog request={discardRequest} onClose={() => setDiscardRequest(null)} testId="project-discard-confirm" />
    </div>
  );
}

function SettingsContent({
  settings,
  editing,
  onDoneEditing,
  onEditSecrets,
  onSavingChange,
  onUnsavedSecretChange,
}: {
  settings: ProjectSettings;
  editing: boolean;
  onDoneEditing: () => void;
  onEditSecrets: () => void;
  /** Lets the page header disable "Cancel editing" while the save is in flight. */
  onSavingChange: (saving: boolean) => void;
  onUnsavedSecretChange: (unsaved: boolean) => void;
}) {
  const { project } = settings;
  const updateProject = useUpdateProject(project.id);
  const archiveProject = useArchiveProject(project.id);
  const restoreProject = useRestoreProject(project.id);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [archiveConfirm, setArchiveConfirm] = useState<ConfirmRequest | null>(null);

  const saving = updateProject.isPending;
  useEffect(() => {
    onSavingChange(saving);
    return () => onSavingChange(false);
  }, [onSavingChange, saving]);

  const resetUpdate = updateProject.reset;
  useEffect(() => {
    if (!editing) {
      resetUpdate();
    }
  }, [editing, resetUpdate]);

  const handleUpdate = (input: UpdateProjectInputRaw) => {
    updateProject.mutate(input, {
      onSuccess: () => onDoneEditing(),
    });
  };

  const handleRequestArchive = () => {
    setArchiveConfirm({
      title: "Archive this project?",
      description: (
        <>
          Archiving <span className="font-medium text-foreground">{project.name}</span> hides it from active views and
          blocks new tasks and task starts until you restore it. Historical tasks, runs, and artifacts remain intact.
        </>
      ),
      confirmLabel: "Archive Project",
      pendingLabel: "Archiving…",
      destructive: false,
      run: () => archiveProject.mutateAsync(),
    });
  };

  return (
    <>
      {project.archivedAt !== null && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <div className="flex items-start gap-2.5">
            <Archive className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden />
            <div>
              <p className="font-medium">Project archived</p>
              <p className="text-xs text-amber-800">
                Archived {formatDateTime(project.archivedAt)}. Task creation and starts are blocked until restored.
              </p>
            </div>
          </div>
          <Button size="sm" variant="outline" onClick={() => restoreProject.mutate()} disabled={restoreProject.isPending}>
            <RotateCcw aria-hidden /> {restoreProject.isPending ? "Restoring…" : "Restore Project"}
          </Button>
        </div>
      )}
      {restoreProject.isError && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          Could not restore project: {restoreProject.error.message}
        </p>
      )}

      {editing ? (
        <ProjectForm
          key={project.id}
          mode="edit"
          initial={settings}
          submitting={updateProject.isPending}
          submitError={updateProject.isError ? updateProject.error.message : null}
          onSubmit={handleUpdate}
          onUnsavedSecretChange={onUnsavedSecretChange}
          onCancel={() => {
            updateProject.reset();
            onDoneEditing();
          }}
        />
      ) : (
        <SettingsView
          settings={settings}
          onEditSecrets={onEditSecrets}
          onArchive={handleRequestArchive}
          archiving={archiveProject.isPending}
          archiveError={archiveProject.isError ? archiveProject.error.message : null}
          onOpenDelete={() => setDeleteOpen(true)}
        />
      )}

      <ConfirmDialog request={archiveConfirm} onClose={() => setArchiveConfirm(null)} testId="project-archive-confirm" />
      <DeleteProjectDialog project={project} open={deleteOpen} onOpenChange={setDeleteOpen} />
    </>
  );
}

function SettingsView({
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
  const { project, github, githubInstallation, repos, secrets, orgSecrets, mainPreview } = settings;
  const config = project.config;
  const repoUrl = `https://github.com/${project.owner}/${project.repo}`;
  const projectSecretNames = new Set(secrets.map((s) => s.name));
  const orgSecretNames = new Set(orgSecrets.map((s) => s.name));
  const savedSecretNames = new Set([...projectSecretNames, ...orgSecretNames]);
  const missingSecrets = extractSecretRefs(config).filter((name) => !savedSecretNames.has(name));
  const workflowsQuery = useProjectGitHubWorkflows(project.id, github.ok);
  const mainOriginCopy = useCopyToClipboard();

  const mainPreviewOrigin = (() => {
    if (!mainPreview?.mainUrl) return null;
    try {
      return new URL(mainPreview.mainUrl).origin;
    } catch {
      return mainPreview.mainUrl;
    }
  })();

  const handleCopyMainOrigin = async () => {
    if (!mainPreviewOrigin) return;
    await mainOriginCopy.copy(mainPreviewOrigin);
  };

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

      <Section id="overview" title="Project" className="scroll-mt-28">
        <dl className="grid gap-y-2.5 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
          <Row label="Name">{project.name}</Row>
          <Row label="Slug">
            <span className="break-all font-mono text-xs">{project.slug}</span>
          </Row>
          <Row label="Repository">
            <a href={repoUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 break-all font-mono text-xs text-blue-700 hover:underline">
              {project.owner}/{project.repo} <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
            </a>
          </Row>
          <Row label="Default branch">
            <span className="font-mono text-xs">{project.defaultBranch}</span>
          </Row>
          <Row label="Config revision">
            <span className="font-mono text-xs">
              v{config.version} · {project.configHash.slice(0, 12)}
            </span>
          </Row>
          <Row label="Registered">{formatDateTime(project.createdAt)}</Row>
          {config.preview?.enabled && mainPreviewOrigin && (
            <Row label="Main Preview">
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-xs">{mainPreviewOrigin}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-xs"
                    onClick={() => void handleCopyMainOrigin()}
                  >
                    {mainOriginCopy.state === "copied" ? (
                      <Check className="h-3 w-3" aria-hidden />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden />
                    )}
                    {mainOriginCopy.state === "copied" ? "Copied" : "Copy"}
                  </Button>
                </div>
                {mainOriginCopy.state === "failed" && (
                  <p role="alert" className="text-[11px] text-red-600">
                    {COPY_FAILED_HINT}
                  </p>
                )}
                <span className="text-xs text-muted-foreground">
                  Register this fixed origin once in Google Cloud OAuth, then promote any task preview to test sign-in flows here.
                </span>
              </div>
            </Row>
          )}
        </dl>
      </Section>

      <Section
        id="github-app"
        title="GitHub connection"
        aside={github.ok ? <Badge variant="success">Connected</Badge> : <Badge variant="destructive">Not connected</Badge>}
      >
        <div className="flex items-start gap-3">
          {github.ok ? (
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" aria-hidden />
          ) : (
            <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" aria-hidden />
          )}
          <div className="min-w-0 text-sm">
            {githubInstallation && (
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                <Badge variant="info" className="text-[10px]">
                  GitHub App: {githubInstallation.accountLogin} ({githubInstallation.accountType})
                </Badge>
                {githubInstallation.suspendedAt && (
                  <Badge variant="destructive" className="text-[10px]">
                    Installation suspended
                  </Badge>
                )}
              </div>
            )}
            {github.ok ? (
              <>
                <p>
                  Authenticated as <span className="font-mono text-xs">{github.login ?? "unknown"}</span> with access to{" "}
                  <span className="font-mono text-xs">
                    {project.owner}/{project.repo}
                  </span>
                  .
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Issues, branches, pull requests, and merges are made through this identity.</p>
              </>
            ) : (
              <>
                <p className="text-red-700">The control plane cannot reach GitHub.</p>
                {github.error && (
                  <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg bg-red-50 px-2 py-1.5 font-mono text-xs text-red-700">
                    {github.error}
                  </pre>
                )}
                {!githubInstallation && (
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Click <span className="font-medium text-foreground">Edit Project</span> to connect a GitHub App
                    installation, or install the GitHub App in{" "}
                    <Link to="/settings/org" className="text-blue-700 hover:underline">
                      Organization Settings
                    </Link>
                    .
                  </p>
                )}
              </>
            )}
          </div>
        </div>
        {repos.length > 0 && (
          <div className="mt-3 border-t border-border pt-3">
            <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Repositories</h3>
            <ul className="space-y-1.5">
              {repos.map((repo) => (
                <li key={repo.key} className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-mono">
                    {repo.owner}/{repo.repo}
                  </span>
                  <span className="text-muted-foreground">default branch {repo.defaultBranch}</span>
                  {repo.isPrimary && (
                    <Badge variant="secondary" className="text-[10px]">
                      Primary
                    </Badge>
                  )}
                  {repo.connection === "installation" && (
                    <Badge variant="success" className="text-[10px]">
                      GitHub App
                    </Badge>
                  )}
                  {repo.connection === "installation_suspended" && (
                    <Badge variant="destructive" className="text-[10px]">
                      Installation suspended
                    </Badge>
                  )}
                  {repo.connection === "token_fallback" && (
                    <Badge variant="info" className="text-[10px]">
                      Project token
                    </Badge>
                  )}
                  {repo.connection === "unconnected" && (
                    <Badge variant="destructive" className="text-[10px]">
                      Not connected
                    </Badge>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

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

      <Section title="Components" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.components.length} configured</span>}>
        <div className="grid gap-3 md:grid-cols-2">
          {config.components.map((component) => (
            <ComponentCard key={component.id} component={component} />
          ))}
        </div>
      </Section>

      {config.reviewers.length > 0 && (
        <Section title="Reviewers" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.reviewers.length} configured</span>}>
          <div className="grid gap-3 md:grid-cols-3">
            {config.reviewers.map((reviewer) => (
              <ReviewerCard key={reviewer.id} reviewer={reviewer} />
            ))}
          </div>
        </Section>
      )}

      <Section title="Deploy Targets" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.deployTargets.length} configured</span>}>
        {config.deployTargets.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Deploy Targets configured.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="pb-2 pr-4 font-semibold">ID</th>
                  <th className="pb-2 pr-4 font-semibold">Name</th>
                  <th className="pb-2 pr-4 font-semibold">Component</th>
                  <th className="pb-2 pr-4 font-semibold">Provider</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {config.deployTargets.map((t) => (
                  <tr key={t.id}>
                    <td className="py-2 pr-4 font-mono text-xs font-semibold">{t.id}</td>
                    <td className="py-2 pr-4">{t.name}</td>
                    <td className="py-2 pr-4 font-mono text-xs">{t.componentId}</td>
                    <td className="py-2 pr-4 text-xs">{PROVIDER_LABEL[t.provider]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section id="concurrency" title="Concurrency" className="scroll-mt-28" aside={<span className="text-xs text-muted-foreground">Starts are blocked at the limit</span>}>
        <ConcurrencyEditor key={project.id} settings={settings} />
      </Section>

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

      <Section
        id="secrets"
        title="Project Secrets"
        className="scroll-mt-28 lg:col-span-2"
        aside={
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <KeyRound className="h-3.5 w-3.5" aria-hidden /> Encrypted at rest · write-only
          </span>
        }
      >
        <div className="flex flex-col gap-4">
          {missingSecrets.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
                <span>
                  Missing secrets referenced in config:{" "}
                  <span className="font-mono font-medium">{missingSecrets.join(", ")}</span>.
                </span>
              </div>
              <Button type="button" variant="outline" size="sm" className="h-7 bg-white text-xs" onClick={onEditSecrets}>
                <Pencil className="h-3 w-3" aria-hidden /> Edit &amp; add secrets
              </Button>
            </div>
          )}
          {secrets.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No project-level secrets configured yet. Click <span className="font-medium text-foreground">Edit Project</span> to store a project-specific token or override an organization secret.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <th className="pb-2 pr-4 font-semibold">Name</th>
                    <th className="pb-2 pr-4 font-semibold">Scope</th>
                    <th className="pb-2 pr-4 font-semibold">Hint</th>
                    <th className="pb-2 font-semibold">Last updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {secrets.map((secret) => (
                    <tr key={secret.name}>
                      <td className="py-2 pr-4 font-mono text-xs font-medium">{secret.name}</td>
                      <td className="py-2 pr-4">
                        {orgSecretNames.has(secret.name) ? (
                          <Badge variant="warning" className="text-[10px]">
                            Overrides org
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px]">
                            Project
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 pr-4 font-mono text-xs text-muted-foreground">{secret.hint}</td>
                      <td className="py-2 text-xs text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {orgSecrets.length > 0 && (
            <div className="border-t border-border pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">Inherited Organization Secrets</h3>
                <Link to="/settings/org" className="text-xs text-blue-700 hover:underline">
                  Manage in Organization Settings
                </Link>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                      <th className="pb-2 pr-4 font-semibold">Name</th>
                      <th className="pb-2 pr-4 font-semibold">Status</th>
                      <th className="pb-2 pr-4 font-semibold">Hint</th>
                      <th className="pb-2 font-semibold">Last updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {orgSecrets.map((secret) => (
                      <tr key={secret.name}>
                        <td className="py-2 pr-4 font-mono text-xs font-medium">{secret.name}</td>
                        <td className="py-2 pr-4">
                          {projectSecretNames.has(secret.name) ? (
                            <Badge variant="secondary" className="text-[10px]">
                              Overridden by project
                            </Badge>
                          ) : (
                            <Badge variant="info" className="text-[10px]">
                              Inherited from org
                            </Badge>
                          )}
                        </td>
                        <td className="py-2 pr-4 font-mono text-xs text-muted-foreground">{secret.hint}</td>
                        <td className="py-2 text-xs text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </Section>

      <Section id="danger-zone" title="Danger Zone" className="scroll-mt-28 lg:col-span-2">
        <div className="flex flex-col gap-3">
          {project.archivedAt === null && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
              <div>
                <p className="text-sm font-medium">Archive this project</p>
                <p className="text-xs text-muted-foreground">
                  Hide this project from active views and block new Tasks while keeping historical Tasks, Runs, and Artifacts intact.
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={onArchive} disabled={archiving}>
                <Archive aria-hidden /> {archiving ? "Archiving…" : "Archive Project"}
              </Button>
            </div>
          )}

          {archiveError && (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              Could not archive project: {archiveError}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50/40 p-3">
            <div>
              <p className="text-sm font-medium text-red-900">Delete permanently</p>
              <p className="text-xs text-red-800">
                Permanently delete this project and cascade-remove all Tasks, Runs, Artifacts, Deployments, and Secrets.
              </p>
            </div>
            <Button type="button" variant="destructive" size="sm" onClick={onOpenDelete}>
              <Trash2 aria-hidden /> Delete Permanently
            </Button>
          </div>
        </div>
      </Section>
    </div>
  );
}

function describeStage(stage: StageConfig): string {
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

function StageDetails({ stage, config }: { stage: StageConfig; config: ProjectConfigV3 }) {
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

function isWorkflowGatedByPipeline(
  wf: GitHubWorkflowSummary,
  pipeline: readonly StageConfig[],
): boolean {
  const fileStem = wf.path
    .split("/")
    .pop()
    ?.replace(/\.ya?ml$/i, "");
  return pipeline.some((stage) => {
    if (stage.kind !== "GITHUB_CHECKS") return false;
    if (matchesCheckFilter(wf.name, stage.include, stage.exclude)) return true;
    if (fileStem && matchesCheckFilter(fileStem, stage.include, stage.exclude)) return true;
    return false;
  });
}

function GitHubWorkflowsSection({
  githubOk,
  pipeline,
  workflows,
  error,
  isPending,
  isFetching,
  onRefresh,
}: {
  githubOk: boolean;
  pipeline: readonly StageConfig[];
  workflows: readonly GitHubWorkflowSummary[];
  error: string | null;
  isPending: boolean;
  isFetching: boolean;
  onRefresh: () => void;
}) {
  const prCount = workflows.filter((w) => w.runsOnPullRequest).length;

  return (
    <Section
      id="workflows"
      title="GitHub PR Workflows"
      className="scroll-mt-28 lg:col-span-2"
      aside={
        <div className="flex items-center gap-2">
          {githubOk && !isPending && (
            <span className="text-xs text-muted-foreground">
              {workflows.length} total · {prCount} on PR
            </span>
          )}
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={!githubOk || isFetching}>
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} aria-hidden /> Refresh
          </Button>
        </div>
      }
    >
      {!githubOk ? (
        <p className="text-sm text-muted-foreground">Connect GitHub to inspect repository workflows.</p>
      ) : isPending ? (
        <p className="text-sm text-muted-foreground">Loading workflows from GitHub…</p>
      ) : error ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          Could not load GitHub workflows: {error}
        </p>
      ) : workflows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No GitHub Actions workflows found in this repository.</p>
      ) : (
        <div className="grid gap-2 md:grid-cols-2">
          {workflows.map((wf) => {
            const href = safeHttpUrl(wf.htmlUrl);
            const gated = wf.runsOnPullRequest && isWorkflowGatedByPipeline(wf, pipeline);
            return (
              <div key={wf.id} className="flex flex-col gap-1.5 rounded-lg border border-border p-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:underline"
                      >
                        {wf.name} <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
                      </a>
                    ) : (
                      <span className="font-semibold">{wf.name}</span>
                    )}
                    <p className="truncate font-mono text-[11px] text-muted-foreground" title={wf.path}>
                      {wf.path}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    <Badge variant={wf.state === "active" ? "success" : "secondary"} className="text-[10px]">
                      {wf.state}
                    </Badge>
                    {wf.runsOnPullRequest && (
                      <Badge variant={gated ? "info" : "outline"} className="text-[10px]">
                        {gated ? "Gated by SDLC" : "Runs on PR (ungated)"}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {wf.triggers.length > 0 ? (
                    wf.triggers.map((tr) => (
                      <Badge
                        key={tr}
                        variant={tr === "pull_request" || tr === "pull_request_target" ? "secondary" : "outline"}
                        className="font-mono text-[10px]"
                      >
                        on: {tr}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[11px] text-muted-foreground">No active YAML triggers detected</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function ReviewerCard({ reviewer }: { reviewer: ReviewerConfig }) {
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

function ComponentCard({ component }: { component: Component }) {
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

function CommandSpecList({ label, specs }: { label: string; specs: readonly CommandSpec[] }) {
  if (specs.length === 0) return null;
  return (
    <div>
      <span className="text-[11px] font-medium text-muted-foreground">{label}:</span>
      <ul className="mt-0.5 flex flex-col gap-0.5">
        {specs.map((spec) => (
          <li key={`${spec.name}:${spec.command}`} className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px]">
            $ {spec.command}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function ConcurrencyEditor({ settings }: { settings: ProjectSettings }) {
  const saved = settings.maxConcurrentTasks;
  const [value, setValue] = useState(String(saved));
  const [savedNotice, setSavedNotice] = useState(false);
  const mutation = useUpdateMaxConcurrentTasks(settings.project.id, settings.project.slug);
  const dirty = value.trim() !== String(saved);

  // Follow the server value (after a save here, or a change made elsewhere).
  // The editor is deliberately not re-keyed on the limit: remounting on every
  // save discarded the mutation state, so "Limit saved." could never render.
  useEffect(() => {
    setValue(String(saved));
  }, [saved]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  // `parseInt` would accept "3.7" (as 3) and "1e1" (as 1); only plain digits are a whole number.
  const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_CONCURRENT_TASKS_LIMIT;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty || !valid || mutation.isPending) return;
    mutation.mutate(parsed, {
      onSuccess: () => setSavedNotice(true),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        {settings.activeTaskCount} of {settings.maxConcurrentTasks} project slots in use ({settings.orgActiveTaskCount} of{" "}
        {settings.maxOrgConcurrentTasks} org-wide). Lowering the limit never stops running Tasks; it only blocks new Starts.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="max-concurrent-tasks" className="text-xs text-muted-foreground">
          Max concurrent tasks (1–{MAX_CONCURRENT_TASKS_LIMIT})
        </label>
        <Input
          id="max-concurrent-tasks"
          type="number"
          min={1}
          max={MAX_CONCURRENT_TASKS_LIMIT}
          className="w-24"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setSavedNotice(false);
          }}
        />
        <Button type="submit" size="sm" disabled={!dirty || !valid || mutation.isPending}>
          {mutation.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
      {!valid && (
        <p role="alert" className="text-xs text-red-600">
          Enter a whole number between 1 and {MAX_CONCURRENT_TASKS_LIMIT}.
        </p>
      )}
      {mutation.isError && (
        <p role="alert" className="text-xs text-red-600">
          Could not save the limit: {mutation.error.message}
        </p>
      )}
      {savedNotice && !dirty && (
        <p role="status" className="text-xs text-emerald-700">
          Limit saved.
        </p>
      )}
    </form>
  );
}

function collectMcpSecretRefs(server: McpServerConfig): string[] {
  if (server.type === "remote") {
    const refs = new Set<string>(extractSecretRefs(server.headers));
    if (server.apiKeySecret) {
      const trimmed = server.apiKeySecret.trim();
      const match = trimmed.match(/^\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}$/);
      refs.add(match?.[1] ?? trimmed);
    }
    return [...refs];
  }
  return extractSecretRefs(server.env);
}

function McpServersSection({
  projectId,
  servers,
  savedSecretNames,
  onEditSecrets,
}: {
  projectId: string;
  servers: readonly McpServerConfig[];
  savedSecretNames: ReadonlySet<string>;
  onEditSecrets: () => void;
}) {
  return (
    <Section
      id="mcp"
      title="MCP Tool Servers"
      className="scroll-mt-28 lg:col-span-2"
      aside={<span className="text-xs text-muted-foreground">{servers.length} configured</span>}
    >
      {servers.length === 0 ? (
        <div className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>
            No MCP servers configured. Connect external tools (Jira, Figma, Linear, Sentry, etc.) either as{" "}
            <span className="font-mono text-foreground">remote</span> HTTP servers (proxied by the control plane) or{" "}
            <span className="font-mono text-foreground">local</span> stdio subprocesses under{" "}
            <span className="font-mono text-foreground">agent.mcpServers</span> in{" "}
            <span className="font-medium text-foreground">Edit Project</span>.
          </p>
          <pre className="overflow-x-auto rounded-lg bg-secondary/60 p-2.5 font-mono text-[11px] text-foreground">
{`{
  "mcpServers": [
    {
      "type": "remote",
      "id": "figma",
      "url": "https://mcp.figma.com/mcp",
      "apiKeySecret": "\${{ secrets.FIGMA_TOKEN }}",
      "stages": ["PLANNING", "DEVELOPMENT"]
    },
    {
      "type": "local",
      "id": "jira",
      "command": ["npx", "-y", "@sooperset/mcp-atlassian"],
      "env": { "JIRA_API_TOKEN": "\${{ secrets.JIRA_API_TOKEN }}" },
      "stages": ["PLANNING", "DEVELOPMENT"]
    }
  ]
}`}
          </pre>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {servers.map((srv) => (
            <McpServerCard
              key={srv.id}
              projectId={projectId}
              server={srv}
              savedSecretNames={savedSecretNames}
              onEditSecrets={onEditSecrets}
            />
          ))}
        </div>
      )}
    </Section>
  );
}

function McpServerCard({
  projectId,
  server,
  savedSecretNames,
  onEditSecrets,
}: {
  projectId: string;
  server: McpServerConfig;
  savedSecretNames: ReadonlySet<string>;
  onEditSecrets: () => void;
}) {
  const { client } = useApi();
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpServerTestResult | null>(null);
  const secretRefs = collectMcpSecretRefs(server);
  const missingRefs = secretRefs.filter((name) => !savedSecretNames.has(name));

  async function handleTest() {
    setTesting(true);
    try {
      const res = await client.testProjectMcpServer(projectId, server.id);
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        serverName: null,
        protocolVersion: null,
        toolCount: 0,
        toolNames: [],
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold">
            {server.name ?? server.id}{" "}
            <span className="font-mono font-normal text-muted-foreground">({server.id})</span>
          </p>
          {server.type === "remote" ? (
            <p className="truncate font-mono text-[11px] text-muted-foreground" title={server.url}>
              {server.url}
            </p>
          ) : (
            <p
              className="truncate font-mono text-[11px] text-muted-foreground"
              title={server.command.join(" ")}
            >
              $ {server.command.join(" ")}
              {server.cwd ? ` (cwd: ${server.cwd})` : ""}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Badge variant="outline" className="text-[10px]">
            {server.type === "remote" ? "Remote" : "Local stdio"}
          </Badge>
          <Badge variant={server.enabled ? "success" : "secondary"} className="text-[10px]">
            {server.enabled ? "Enabled" : "Disabled"}
          </Badge>
          {server.type === "remote" && (
            <Button type="button" variant="outline" size="sm" onClick={() => void handleTest()} disabled={testing}>
              <Plug className="h-3 w-3" aria-hidden /> {testing ? "Testing…" : "Test"}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <span className="text-[11px] text-muted-foreground">Stages:</span>
        {server.stages.map((st) => (
          <Badge key={st} variant="secondary" className="font-mono text-[10px]">
            {st}
          </Badge>
        ))}
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">{Math.round(server.timeoutMs / 1000)}s</span>
      </div>

      {secretRefs.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">Secrets:</span>
          {secretRefs.map((ref) => (
            <Badge
              key={ref}
              variant={savedSecretNames.has(ref) ? "success" : "warning"}
              className="font-mono text-[10px]"
            >
              {ref} {savedSecretNames.has(ref) ? "✓" : "missing"}
            </Badge>
          ))}
        </div>
      )}

      {missingRefs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-800">
          <span>
            Add <span className="font-mono font-medium">{missingRefs.join(", ")}</span> in Project Secrets before running tasks.
          </span>
          <button
            type="button"
            onClick={onEditSecrets}
            className="font-medium text-amber-950 underline underline-offset-2 hover:text-foreground"
          >
            Edit &amp; add secrets
          </button>
        </div>
      )}

      {server.type === "remote" && server.allowedTools && server.allowedTools.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">Allowed tools:</span>
          {server.allowedTools.slice(0, 6).map((pat) => (
            <Badge key={pat} variant="outline" className="font-mono text-[10px]">
              {pat}
            </Badge>
          ))}
          {server.allowedTools.length > 6 && (
            <span className="text-[11px] text-muted-foreground">+{server.allowedTools.length - 6} more</span>
          )}
        </div>
      )}

      {server.type === "local" && (
        <p className="text-[11px] text-muted-foreground">Runs as a subprocess inside worker sandboxes.</p>
      )}

      {testResult && (
        <div
          className={cn(
            "rounded-md border px-2.5 py-2",
            testResult.ok ? "border-emerald-200 bg-emerald-50/70 text-emerald-900" : "border-red-200 bg-red-50 text-red-800",
          )}
        >
          {testResult.ok ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
                <span>
                  Connected{testResult.serverName ? ` to ${testResult.serverName}` : ""} · {testResult.toolCount} tool(s)
                </span>
                <span className="font-mono text-[10px] text-emerald-700">
                  {testResult.latencyMs}ms{testResult.protocolVersion ? ` · MCP ${testResult.protocolVersion}` : ""}
                </span>
              </div>
              {testResult.toolNames.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {testResult.toolNames.slice(0, 20).map((tool) => (
                    <Badge key={tool} variant="outline" className="bg-white/80 font-mono text-[10px]">
                      {tool}
                    </Badge>
                  ))}
                  {testResult.toolNames.length > 20 && (
                    <span className="text-[10px] text-emerald-800">+{testResult.toolNames.length - 20} more</span>
                  )}
                </div>
              )}
            </div>
          ) : (
            <p className="break-words font-mono text-[11px]">{testResult.error ?? "Connection failed"}</p>
          )}
        </div>
      )}
    </div>
  );
}

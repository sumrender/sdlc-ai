import { useEffect, useState, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Pencil,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  MAX_CONCURRENT_TASKS_LIMIT,
  extractSecretRefs,
  type CommandSpec,
  type Component,
  type DeployProviderKind,
  type ProjectConfigV3,
  type ProjectSettings,
  type StageConfig,
  type UpdateProjectInputRaw,
} from "@sdlc-ai/shared";
import { DeleteProjectDialog } from "~/components/DeleteProjectDialog";
import { STAGE_KIND_BADGE } from "~/components/KanbanColumn";
import { ProjectForm } from "~/components/ProjectForm";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  useArchiveProject,
  useProjectSettings,
  useRestoreProject,
  useUpdateMaxConcurrentTasks,
  useUpdateProject,
} from "~/lib/settings-query";
import { formatDateTime, resolveStageName } from "~/lib/task-detail";
import { cn } from "~/lib/utils";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

export const Route = createFileRoute("/projects/$slug/settings")({
  component: ProjectSettingsPage,
});

const PROVIDER_LABEL: Record<DeployProviderKind, string> = {
  "cloudflare-worker": "Cloudflare Worker",
  render: "Render",
  "github-actions": "GitHub Actions",
  "http-health": "HTTP Health",
};

function ProjectSettingsPage() {
  const { slug } = Route.useParams();
  const query = useProjectSettings(slug);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEditing(false);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
    }
  }, [slug]);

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
          <h1 className="mt-1.5 text-xl font-semibold tracking-tight">Settings</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            Project configuration (v3), pipeline stages, components, deploy targets, and encrypted secrets.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {query.data && (
            <Button variant={editing ? "secondary" : "default"} size="sm" onClick={() => setEditing((v) => !v)}>
              {editing ? (
                <>
                  <X /> Cancel editing
                </>
              ) : (
                <>
                  <Pencil /> Edit Project
                </>
              )}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCw className={cn(query.isFetching && "animate-spin")} /> Re-read
          </Button>
        </div>
      </header>

      {query.isPending && <p className="text-sm text-muted-foreground">Reading Project "{slug}"…</p>}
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
          onDoneEditing={() => setEditing(false)}
        />
      )}
    </div>
  );
}

function SettingsContent({
  settings,
  editing,
  onDoneEditing,
}: {
  settings: ProjectSettings;
  editing: boolean;
  onDoneEditing: () => void;
}) {
  const { project } = settings;
  const updateProject = useUpdateProject(project.id);
  const archiveProject = useArchiveProject(project.id);
  const restoreProject = useRestoreProject(project.id);
  const [deleteOpen, setDeleteOpen] = useState(false);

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
            <RotateCcw /> {restoreProject.isPending ? "Restoring…" : "Restore Project"}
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
          onCancel={() => {
            updateProject.reset();
            onDoneEditing();
          }}
        />
      ) : (
        <SettingsView
          settings={settings}
          onArchive={() => archiveProject.mutate()}
          archiving={archiveProject.isPending}
          archiveError={archiveProject.isError ? archiveProject.error.message : null}
          onOpenDelete={() => setDeleteOpen(true)}
        />
      )}

      <DeleteProjectDialog project={project} open={deleteOpen} onOpenChange={setDeleteOpen} />
    </>
  );
}

function SettingsView({
  settings,
  onArchive,
  archiving,
  archiveError,
  onOpenDelete,
}: {
  settings: ProjectSettings;
  onArchive: () => void;
  archiving: boolean;
  archiveError: string | null;
  onOpenDelete: () => void;
}) {
  const { project, github, secrets } = settings;
  const config = project.config;
  const repoUrl = `https://github.com/${project.owner}/${project.repo}`;
  const savedSecretNames = new Set(secrets.map((s) => s.name));
  const missingSecrets = extractSecretRefs(config).filter((name) => !savedSecretNames.has(name));

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Section title="Project">
        <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-y-2.5 text-sm">
          <Row label="Name">{project.name}</Row>
          <Row label="Slug">
            <span className="font-mono text-xs">{project.slug}</span>
          </Row>
          <Row label="Repository">
            <a href={repoUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-blue-700 hover:underline">
              {project.owner}/{project.repo} <ExternalLink className="h-3 w-3" aria-hidden />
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
        </dl>
      </Section>

      <Section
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
              </>
            )}
          </div>
        </div>
      </Section>

      <Section title="Pipeline" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.pipeline.length} stages</span>}>
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {config.pipeline.map((stage, idx) => (
            <li key={stage.id} className="flex flex-col gap-1 rounded-lg border border-border p-3 text-xs">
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
            </li>
          ))}
        </ol>
      </Section>

      <Section title="Components" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.components.length} configured</span>}>
        <div className="grid gap-3 md:grid-cols-2">
          {config.components.map((component) => (
            <ComponentCard key={component.id} component={component} />
          ))}
        </div>
      </Section>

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

      <Section title="Concurrency" aside={<span className="text-xs text-muted-foreground">Starts are blocked at the limit</span>}>
        <ConcurrencyEditor key={`${project.id}:${settings.maxConcurrentTasks}`} settings={settings} />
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
          <Row label="Integrations">
            {settings.fakes ? <Badge variant="warning">Fakes (no Docker, GitHub, or deploy providers)</Badge> : <Badge variant="success">Live</Badge>}
          </Row>
          <Row label="Active Tasks">
            {settings.activeTasks.length > 0 ? (
              <ul className="flex flex-col gap-1">
                <li className="text-xs text-muted-foreground">
                  {settings.activeTaskCount} of {settings.maxConcurrentTasks} project slots ({settings.globalActiveTaskCount} of{" "}
                  {settings.maxGlobalConcurrentTasks} host-wide)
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
                None for this project ({settings.globalActiveTaskCount} of {settings.maxGlobalConcurrentTasks} host-wide).
              </span>
            )}
          </Row>
        </dl>
      </Section>

      <Section
        title="Project Secrets"
        className="lg:col-span-2"
        aside={
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <KeyRound className="h-3.5 w-3.5" aria-hidden /> Encrypted at rest · write-only
          </span>
        }
      >
        <div className="flex flex-col gap-3">
          {missingSecrets.length > 0 && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
              <span>
                Missing secrets referenced in config:{" "}
                <span className="font-mono font-medium">{missingSecrets.join(", ")}</span>. Click Edit Project to add them.
              </span>
            </div>
          )}
          {secrets.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No project secrets configured yet. Click <span className="font-medium text-foreground">Edit Project</span> to store a GitHub
              token or config secret.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <th className="pb-2 pr-4 font-semibold">Name</th>
                    <th className="pb-2 pr-4 font-semibold">Hint</th>
                    <th className="pb-2 font-semibold">Last updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {secrets.map((secret) => (
                    <tr key={secret.name}>
                      <td className="py-2 pr-4 font-mono text-xs font-medium">{secret.name}</td>
                      <td className="py-2 pr-4 font-mono text-xs text-muted-foreground">{secret.hint}</td>
                      <td className="py-2 text-xs text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Section>

      <Section title="Danger Zone" className="lg:col-span-2">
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
                <Archive /> {archiving ? "Archiving…" : "Archive Project"}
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
              <Trash2 /> Delete Permanently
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
    case "AGENT_REVIEW":
      return `Reviewers: ${stage.reviewerIds.join(", ")} · on reject: ${stage.onReject}`;
    case "HUMAN_REVIEW":
      return stage.allowMerge ? "Allows Approve & Merge" : "Approval gate (no auto-merge)";
    case "DEPLOY":
      return `Targets: ${stage.deployTargetIds.join(", ")}`;
  }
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
        {specs.map((spec, idx) => (
          <li key={`${spec.name}-${idx}`} className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px]">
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
  const [value, setValue] = useState(String(settings.maxConcurrentTasks));
  const [savedValue, setSavedValue] = useState(settings.maxConcurrentTasks);
  const mutation = useUpdateMaxConcurrentTasks(settings.project.id);
  const dirty = value !== String(savedValue ?? settings.maxConcurrentTasks);

  const parsed = Number.parseInt(value, 10);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_CONCURRENT_TASKS_LIMIT;

  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        {settings.activeTaskCount} of {settings.maxConcurrentTasks} project slots in use ({settings.globalActiveTaskCount} of{" "}
        {settings.maxGlobalConcurrentTasks} host-wide). Lowering the limit never stops running Tasks; it only blocks new Starts.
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
          onChange={(e) => setValue(e.target.value)}
        />
        <Button
          size="sm"
          disabled={!dirty || !valid || mutation.isPending}
          onClick={() => {
            if (!valid) return;
            mutation.mutate(parsed, { onSuccess: (next) => setSavedValue(next.maxConcurrentTasks) });
          }}
        >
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
      {mutation.isSuccess && !dirty && <p className="text-xs text-emerald-700">Limit saved.</p>}
    </div>
  );
}

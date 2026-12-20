import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Github,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wand2,
  XCircle,
} from "lucide-react";
import {
  DEFAULT_MAX_CONCURRENT_TASKS,
  MAX_CONCURRENT_TASKS_LIMIT,
  ProjectConfigV3Schema,
  ProjectSlugSchema,
  SecretNameSchema,
  buildConfigGeneratorPrompt,
  extractSecretRefs,
  slugifyProject,
  type AvailableModel,
  type CreateProjectInputRaw,
  type ProjectConfigV3,
  type ProjectSettings,
  type SecretMeta,
  type UpdateProjectInputRaw,
} from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { STAGE_KIND_BADGE } from "~/components/KanbanColumn";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { useApi } from "~/lib/api-context";
import { useAuthMe } from "~/lib/auth-query";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import { partitionModelsByTier, type PartitionedModels } from "~/lib/models";
import { useGitHubInstallationRepos, useGitHubInstallations, useOrgSecrets } from "~/lib/org-query";
import {
  useAvailableModels,
  useDeleteProjectSecret,
  useTestProjectConnection,
  useUpsertProjectSecret,
} from "~/lib/settings-query";
import { formatDateTime } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

export type ProjectFormProps =
  | {
      mode: "create";
      submitting: boolean;
      submitError: string | null;
      onSubmit: (input: CreateProjectInputRaw) => void;
      onCancel?: () => void;
      onUnsavedSecretChange?: (unsaved: boolean) => void;
    }
  | {
      mode: "edit";
      initial: ProjectSettings;
      submitting: boolean;
      submitError: string | null;
      onSubmit: (input: UpdateProjectInputRaw) => void;
      onCancel?: () => void;
      /** Reports whether a secret name/value is typed in but not yet saved. */
      onUnsavedSecretChange?: (unsaved: boolean) => void;
    };

interface DraftSecretRow {
  id: string;
  name: string;
  value: string;
}

interface StarterTemplate {
  id: string;
  label: string;
  description: string;
  config: ProjectConfigV3;
}

const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: "node-vite-spa",
    label: "Node / Vite SPA",
    description: "TypeScript frontend with typecheck, build, and unit tests",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { pnpm: "9" },
        globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
      },
      components: [
        {
          id: "web",
          name: "Web App",
          dir: ".",
          paths: ["src/**", "index.html", "package.json"],
          testPaths: ["src/**/*.test.*"],
          checks: [
            { name: "typecheck", command: "pnpm typecheck" },
            { name: "build", command: "pnpm build" },
          ],
          unitTests: [{ name: "unit", command: "pnpm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "node-api-postgres",
    label: "Node API + Postgres",
    description: "Backend service with a Postgres 16 sidecar and DB secret",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { pnpm: "9" },
        env: {
          DATABASE_URL: "postgres://postgres:${{ secrets.DB_PASSWORD }}@postgres:5432/app",
        },
        globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: {
              POSTGRES_USER: "postgres",
              POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}",
              POSTGRES_DB: "app",
            },
            readyTimeoutSec: 60,
          },
        ],
      },
      components: [
        {
          id: "api",
          name: "Backend API",
          dir: ".",
          paths: ["src/**", "package.json"],
          testPaths: ["src/**/*.test.*"],
          checks: [{ name: "typecheck", command: "pnpm typecheck" }],
          unitTests: [{ name: "unit", command: "pnpm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "python-fastapi",
    label: "Python / FastAPI",
    description: "Python 3.12 + uv service with ruff checks and pytest",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { python: "3.12", uv: "latest" },
        globalSetup: [{ name: "install", command: "uv sync" }],
      },
      components: [
        {
          id: "api",
          name: "FastAPI Service",
          dir: ".",
          paths: ["app/**", "tests/**", "pyproject.toml"],
          testPaths: ["tests/**/*.py"],
          checks: [{ name: "lint", command: "uv run ruff check ." }],
          unitTests: [{ name: "pytest", command: "uv run pytest" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "minimal-check-only",
    label: "Minimal Check-Only",
    description: "Lightweight single-component manifest running npm test",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        {
          id: "app",
          name: "Application",
          dir: ".",
          paths: ["**"],
          checks: [{ name: "test", command: "npm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
];

type ConfigParseResult =
  | { ok: true; empty: false; config: ProjectConfigV3 }
  | { ok: false; empty: boolean; syntaxError: string | null; issues: Array<{ path: string; message: string }> };

function parseConfigJson(rawText: string): ConfigParseResult {
  if (rawText.trim().length === 0) {
    return { ok: false, empty: true, syntaxError: null, issues: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      empty: false,
      syntaxError: err instanceof Error ? err.message : "Invalid JSON syntax",
      issues: [],
    };
  }
  const parsed = ProjectConfigV3Schema.safeParse(raw);
  if (parsed.success) {
    return { ok: true, empty: false, config: parsed.data };
  }
  return {
    ok: false,
    empty: false,
    syntaxError: null,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : "root",
      message: issue.message,
    })),
  };
}

export function ProjectForm(props: ProjectFormProps) {
  const isEdit = props.mode === "edit";
  const initialProject = isEdit ? props.initial.project : null;

  const [name, setName] = useState(initialProject?.name ?? "");
  const [slug, setSlug] = useState(initialProject?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(isEdit);
  const [owner, setOwner] = useState(initialProject?.owner ?? "");
  const [repo, setRepo] = useState(initialProject?.repo ?? "");
  const [defaultBranch, setDefaultBranch] = useState(initialProject?.defaultBranch ?? "main");
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(
    String(initialProject?.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS),
  );

  const [githubInstallationId, setGithubInstallationId] = useState<string | null>(
    initialProject?.githubInstallationId ?? null,
  );
  const [connectingInstall, setConnectingInstall] = useState(false);
  const [connectInstallError, setConnectInstallError] = useState<string | null>(null);

  const [configJson, setConfigJson] = useState<string>(() =>
    initialProject ? JSON.stringify(initialProject.config, null, 2) : "",
  );
  const promptCopy = useCopyToClipboard();
  const secretValueInputRef = useRef<HTMLInputElement | null>(null);

  const [draftSecrets, setDraftSecrets] = useState<DraftSecretRow[]>([]);
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [secretError, setSecretError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const { client } = useApi();
  const authMe = useAuthMe();
  const activeOrgId = authMe.data?.activeOrg.id;
  const githubAppEnabled = authMe.data?.githubAppEnabled ?? false;
  const activeRole = authMe.data?.activeOrg.role;
  const isOrgAdmin = activeRole === "owner" || activeRole === "admin";

  const installationsQuery = useGitHubInstallations(activeOrgId, Boolean(activeOrgId && githubAppEnabled));
  const installations = installationsQuery.data ?? [];
  const activeInstallations = useMemo(
    () => installations.filter((inst) => inst.suspendedAt === null),
    [installations],
  );
  const selectedInstallation = useMemo(
    () => installations.find((inst) => inst.id === githubInstallationId) ?? null,
    [installations, githubInstallationId],
  );
  const selectedInstallationSuspended = Boolean(selectedInstallation?.suspendedAt);

  useEffect(() => {
    if (!isEdit && githubAppEnabled && !githubInstallationId && activeInstallations.length > 0) {
      setGithubInstallationId(activeInstallations[0]!.id);
    }
  }, [isEdit, githubAppEnabled, githubInstallationId, activeInstallations]);

  const reposQuery = useGitHubInstallationRepos(
    activeOrgId,
    githubInstallationId ?? undefined,
    Boolean(activeOrgId && githubInstallationId && !selectedInstallationSuspended),
  );
  const orgSecretsQuery = useOrgSecrets(activeOrgId, Boolean(activeOrgId) && !isEdit);

  const testConn = useTestProjectConnection();
  const upsertSecret = useUpsertProjectSecret(initialProject?.id ?? "", initialProject?.slug);
  const deleteSecret = useDeleteProjectSecret(initialProject?.id ?? "", initialProject?.slug);
  const modelsQuery = useAvailableModels(initialProject?.id);
  const availableModels = hydrated ? (modelsQuery.data?.models ?? []) : [];
  const partitionedModels = useMemo(() => partitionModelsByTier(availableModels), [availableModels]);

  const existingSecrets: SecretMeta[] = isEdit ? props.initial.secrets : [];
  const orgSecrets: SecretMeta[] = isEdit ? props.initial.orgSecrets : (orgSecretsQuery.data?.secrets ?? []);
  const orgSecretNames = useMemo(() => new Set(orgSecrets.map((s) => s.name)), [orgSecrets]);

  const configResult = useMemo(() => parseConfigJson(configJson), [configJson]);

  const slugValidation = useMemo(() => {
    if (isEdit) return null;
    const candidate = slug.trim();
    if (!candidate) return null;
    return ProjectSlugSchema.safeParse(candidate);
  }, [isEdit, slug]);

  // `parseInt` would accept "3.7" (as 3) and "1e1" (as 1); only plain digits are a whole number.
  const trimmedConcurrency = maxConcurrentTasks.trim();
  const parsedConcurrency = /^\d+$/.test(trimmedConcurrency) ? Number(trimmedConcurrency) : Number.NaN;
  const concurrencyValid =
    Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1 && parsedConcurrency <= MAX_CONCURRENT_TASKS_LIMIT;
  const defaultBranchValid = defaultBranch.trim().length > 0;

  const referencedSecrets = useMemo(
    () => (configResult.ok ? extractSecretRefs(configResult.config) : []),
    [configResult],
  );

  const configuredSecretNames = useMemo(() => {
    const names = new Set<string>(existingSecrets.map((s) => s.name));
    for (const s of orgSecrets) names.add(s.name);
    for (const row of draftSecrets) names.add(row.name);
    return names;
  }, [existingSecrets, orgSecrets, draftSecrets]);

  const missingSecretRefs = useMemo(
    () => referencedSecrets.filter((ref) => !configuredSecretNames.has(ref)),
    [referencedSecrets, configuredSecretNames],
  );

  const requiresInstallation = githubAppEnabled && !isEdit;
  const canSubmit =
    !props.submitting &&
    (!requiresInstallation || Boolean(githubInstallationId)) &&
    Boolean(owner.trim()) &&
    Boolean(repo.trim()) &&
    Boolean(defaultBranch.trim()) &&
    concurrencyValid &&
    configResult.ok &&
    (slugValidation === null || slugValidation.success);

  const handleInstallGitHubApp = async () => {
    if (!activeOrgId) return;
    setConnectingInstall(true);
    setConnectInstallError(null);
    const returnTo =
      isEdit && initialProject
        ? `/projects/${initialProject.slug}/settings`
        : "/projects/new?github_app=connected";
    try {
      const res = await client.getGitHubAppInstallUrl(activeOrgId, returnTo);
      window.location.assign(res.url);
    } catch (err) {
      setConnectInstallError(err instanceof Error ? err.message : String(err));
      setConnectingInstall(false);
    }
  };

  const handleRepoChange = (nextRepo: string) => {
    setRepo(nextRepo);
    setValidationError(null);
    if (!isEdit && !slugTouched) {
      setSlug(nextRepo.trim() ? slugifyProject(nextRepo) : "");
    }
  };

  const agentConfigPrompt = useMemo(
    () =>
      buildConfigGeneratorPrompt({
        owner: owner.trim() || undefined,
        repo: repo.trim() || undefined,
        defaultBranch: defaultBranch.trim() || undefined,
      }),
    [owner, repo, defaultBranch],
  );

  const handleCopyAgentPrompt = async () => {
    await promptCopy.copy(agentConfigPrompt);
  };

  const prefillSecretName = (secretName: string) => {
    setNewSecretName(secretName);
    setSecretError(null);
    requestAnimationFrame(() => {
      secretValueInputRef.current?.focus();
    });
  };

  const handleFormatJson = () => {
    try {
      const parsed: unknown = JSON.parse(configJson);
      setConfigJson(JSON.stringify(parsed, null, 2));
      setValidationError(null);
    } catch {
      // Syntax error is already shown inline by configResult.
    }
  };

  const currentModels = configResult.ok ? configResult.config.agent.models : null;

  const handleAgentModelChange = (role: "developer" | "fast", nextModelId: string) => {
    if (!configResult.ok) return;
    const nextConfig: ProjectConfigV3 = {
      ...configResult.config,
      agent: {
        ...configResult.config.agent,
        models: {
          ...configResult.config.agent.models,
          [role]: nextModelId,
        },
      },
    };
    setConfigJson(JSON.stringify(nextConfig, null, 2));
    setValidationError(null);
  };

  // A secret typed into the name/value fields but not yet saved (edit) or
  // staged (create). It is not part of the project form's payload, so
  // submitting or leaving would silently drop it.
  const hasUnsavedSecret = newSecretName.trim().length > 0 || newSecretValue.length > 0;
  const reportUnsavedSecret = props.onUnsavedSecretChange;
  useEffect(() => {
    reportUnsavedSecret?.(hasUnsavedSecret);
  }, [hasUnsavedSecret, reportUnsavedSecret]);
  useEffect(() => () => reportUnsavedSecret?.(false), [reportUnsavedSecret]);

  useEffect(() => {
    if (!hasUnsavedSecret) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedSecret]);

  const discardSecretDraft = () => {
    setNewSecretName("");
    setNewSecretValue("");
    setSecretError(null);
    setValidationError(null);
  };

  /** Enter in a secret field saves that secret; it must never submit the project form around it. */
  const handleSecretKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (upsertSecret.isPending) return;
    saveSecret();
  };

  const saveSecret = () => {
    // Secret names are case-sensitive and referenced verbatim from the
    // project config, so the name is validated as typed, never re-cased.
    const cleanName = newSecretName.trim();
    const nameParsed = SecretNameSchema.safeParse(cleanName);
    if (!nameParsed.success) {
      setSecretError(nameParsed.error.issues[0]?.message ?? "Invalid secret name");
      return;
    }
    if (!newSecretValue) {
      setSecretError("Secret value cannot be empty");
      return;
    }
    setSecretError(null);
    if (isEdit) {
      upsertSecret.mutate(
        { name: cleanName, input: { value: newSecretValue } },
        {
          onSuccess: () => {
            setNewSecretName("");
            setNewSecretValue("");
          },
          onError: (err) => setSecretError(err.message),
        },
      );
      return;
    }
    setDraftSecrets((prev) => [
      ...prev.filter((r) => r.name !== cleanName),
      { id: crypto.randomUUID(), name: cleanName, value: newSecretValue },
    ]);
    setNewSecretName("");
    setNewSecretValue("");
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    if (hasUnsavedSecret) {
      const label = newSecretName.trim() ? `"${newSecretName.trim()}"` : "a secret value";
      const action = isEdit ? "Save secret" : "Stage secret";
      const message = `You typed ${label} in the secrets section but have not saved it. Click "${action}" or discard it, then submit again.`;
      setSecretError(message);
      setValidationError(message);
      return;
    }

    if (requiresInstallation && !githubInstallationId) {
      setValidationError("Select a GitHub App installation and repository.");
      return;
    }
    if (!owner.trim() || !repo.trim() || !defaultBranch.trim()) {
      setValidationError("Repository owner, repo, and default branch are required.");
      return;
    }
    if (!isEdit && slug.trim() && slugValidation && !slugValidation.success) {
      setValidationError(slugValidation.error.issues[0]?.message ?? "Invalid project slug.");
      return;
    }
    if (!concurrencyValid) {
      setValidationError(`Max concurrent tasks must be a whole number between 1 and ${MAX_CONCURRENT_TASKS_LIMIT}.`);
      return;
    }
    if (!configResult.ok) {
      setValidationError(
        configResult.empty
          ? "Choose a starter template or paste a valid Project Manifest JSON."
          : configResult.syntaxError ?? configResult.issues[0]?.message ?? "Project config is invalid.",
      );
      return;
    }

    const secretsMap: Record<string, string> = {};
    if (!isEdit) {
      for (const row of draftSecrets) secretsMap[row.name] = row.value;
    }

    const repository = {
      owner: owner.trim(),
      repo: repo.trim(),
      defaultBranch: defaultBranch.trim(),
    };

    if (props.mode === "create") {
      props.onSubmit({
        ...(slug.trim() ? { slug: slug.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
        repository,
        ...(githubInstallationId ? { githubInstallationId } : {}),
        config: configResult.config,
        maxConcurrentTasks: parsedConcurrency,
        ...(Object.keys(secretsMap).length > 0 ? { secrets: secretsMap } : {}),
      });
      return;
    }

    props.onSubmit({
      ...(name.trim() ? { name: name.trim() } : {}),
      repository,
      githubInstallationId,
      config: configResult.config,
      maxConcurrentTasks: parsedConcurrency,
      ...(Object.keys(secretsMap).length > 0 ? { secrets: secretsMap } : {}),
    });
  };

  const selectedRepoFullName = owner && repo ? `${owner}/${repo}` : "";
  const fetchedRepos = reposQuery.data?.repos ?? [];
  const hasSelectedRepoInList = Boolean(
    selectedRepoFullName && fetchedRepos.some((r) => r.fullName === selectedRepoFullName),
  );

  const testConnectionSection = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 text-xs">
        {testConn.data ? (
          <div
            role={testConn.data.ok ? "status" : "alert"}
            className={cn(
              "flex items-center gap-1.5",
              testConn.data.ok ? "text-emerald-700" : "text-red-600",
            )}
          >
            {testConn.data.ok ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>Connected as {testConn.data.login ?? "unknown"}</span>
              </>
            ) : (
              <>
                <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{testConn.data.error ?? "Connection failed"}</span>
              </>
            )}
          </div>
        ) : testConn.isError ? (
          <p role="alert" className="text-red-600">{testConn.error.message}</p>
        ) : githubAppEnabled ? (
          <p className="text-[11px] text-muted-foreground">
            {selectedRepoFullName ? (
              <>
                Selected: <span className="font-mono text-foreground">{selectedRepoFullName}</span>
              </>
            ) : (
              "Don't see your repository? Grant access via Configure GitHub App."
            )}
          </p>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            Verify repository connectivity with the configured GitHub integration.
          </p>
        )}
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="project-test-connection-btn"
        disabled={
          !owner.trim() ||
          !repo.trim() ||
          (githubAppEnabled && !githubInstallationId && !initialProject) ||
          testConn.isPending
        }
        onClick={() =>
          testConn.mutate({
            owner: owner.trim(),
            repo: repo.trim(),
            ...(githubInstallationId ? { githubInstallationId } : {}),
            ...(initialProject ? { projectId: initialProject.id } : {}),
          })
        }
      >
        {testConn.isPending ? "Testing…" : "Test GitHub Connection"}
      </Button>
    </div>
  );

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-4"
      data-testid="project-form"
      data-hydrated={hydrated ? "true" : "false"}
    >
      <Section title="Repository & Identity">
        <div className="grid gap-4 sm:grid-cols-2">
          {githubAppEnabled && (
            <div className="sm:col-span-2 rounded-lg border border-border bg-secondary/30 p-3.5">
              {installationsQuery.isPending ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  <span>Loading GitHub App installations…</span>
                </div>
              ) : installationsQuery.isError ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-red-600">
                  <span>Could not load GitHub App installations: {installationsQuery.error.message}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void installationsQuery.refetch()}
                  >
                    Retry
                  </Button>
                </div>
              ) : activeInstallations.length === 0 ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <Github className="h-3.5 w-3.5" aria-hidden />
                        <span>Connect GitHub App</span>
                      </div>
                      {installations.length > 0 ? (
                        <p className="mt-1 text-xs text-amber-800">
                          Your organization&apos;s GitHub App installation is suspended. Unsuspend it in GitHub or manage
                          installations in{" "}
                          <Link to="/settings/org" className="font-medium text-blue-700 hover:underline">
                            Organization Settings
                          </Link>
                          .
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Install the SDLC-AI GitHub App on your GitHub account or organization to select repositories —
                          no Personal Access Tokens required.
                        </p>
                      )}
                      {!isOrgAdmin && installations.length === 0 && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Ask an organization admin to install the GitHub App in{" "}
                          <Link to="/settings/org" className="font-medium text-blue-700 hover:underline">
                            Organization Settings
                          </Link>
                          .
                        </p>
                      )}
                    </div>
                    {isOrgAdmin && (
                      <Button
                        type="button"
                        size="sm"
                        data-testid="project-install-github-app-btn"
                        disabled={connectingInstall}
                        onClick={() => void handleInstallGitHubApp()}
                      >
                        <Github className="h-3.5 w-3.5" aria-hidden />
                        {connectingInstall ? "Redirecting…" : "Install GitHub App"}
                      </Button>
                    )}
                  </div>
                  {isEdit && selectedRepoFullName && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span>Current repository:</span>
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {selectedRepoFullName}
                      </Badge>
                    </div>
                  )}
                  {connectInstallError && (
                    <p role="alert" className="text-xs text-red-600">
                      {connectInstallError}
                    </p>
                  )}
                  {isEdit && selectedRepoFullName && (
                    <div className="border-t border-border/70 pt-2.5">{testConnectionSection}</div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Github className="h-3.5 w-3.5" aria-hidden />
                      <span>GitHub Repository</span>
                    </div>
                    <div className="flex items-center gap-2">
                      {githubInstallationId && !selectedInstallationSuspended && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-[11px]"
                          onClick={() => void reposQuery.refetch()}
                          disabled={reposQuery.isFetching}
                        >
                          <RefreshCw
                            className={cn("h-3 w-3", reposQuery.isFetching && "animate-spin")}
                            aria-hidden
                          />
                          Refresh
                        </Button>
                      )}
                      {isOrgAdmin ? (
                        <button
                          type="button"
                          disabled={connectingInstall}
                          onClick={() => void handleInstallGitHubApp()}
                          className="text-[11px] font-medium text-blue-700 hover:underline disabled:opacity-50"
                        >
                          {connectingInstall ? "Redirecting…" : "Configure GitHub App"}
                        </button>
                      ) : (
                        <Link to="/settings/org" className="text-[11px] font-medium text-blue-700 hover:underline">
                          Manage installations
                        </Link>
                      )}
                    </div>
                  </div>

                  {isEdit && !githubInstallationId && (
                    <div
                      role="status"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                    >
                      <span>
                        This project is not yet linked to a GitHub App installation. Select an installation below to
                        enable automatic short-lived GitHub tokens.
                      </span>
                      {selectedRepoFullName && (
                        <Badge variant="outline" className="bg-white font-mono text-[11px]">
                          {selectedRepoFullName}
                        </Badge>
                      )}
                    </div>
                  )}

                  {selectedInstallationSuspended && (
                    <div
                      role="alert"
                      className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                    >
                      The currently linked GitHub App installation ({selectedInstallation?.accountLogin}) is suspended.
                      Select an active installation below or unsuspend it on GitHub.
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Installation" htmlFor="pf-gh-installation" required={!isEdit}>
                      <select
                        id="pf-gh-installation"
                        data-testid="project-github-installation-select"
                        value={githubInstallationId ?? ""}
                        onChange={(e) => {
                          const nextId = e.target.value || null;
                          setGithubInstallationId(nextId);
                          setValidationError(null);
                          testConn.reset();
                          if (!isEdit) {
                            setOwner("");
                            handleRepoChange("");
                          }
                        }}
                        className="h-9 w-full rounded-md border border-input bg-background px-3 text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        {isEdit && !githubInstallationId && (
                          <option value="" disabled>
                            Select an installation…
                          </option>
                        )}
                        {selectedInstallationSuspended && selectedInstallation && (
                          <option value={selectedInstallation.id} disabled>
                            {selectedInstallation.accountLogin} ({selectedInstallation.accountType} — Suspended)
                          </option>
                        )}
                        {activeInstallations.map((inst) => (
                          <option key={inst.id} value={inst.id}>
                            {inst.accountLogin} ({inst.accountType})
                          </option>
                        ))}
                      </select>
                    </Field>

                    <Field label="Repository" htmlFor="pf-gh-repo-picker" required={!isEdit}>
                      <select
                        id="pf-gh-repo-picker"
                        data-testid="project-github-repo-select"
                        disabled={!githubInstallationId || selectedInstallationSuspended || reposQuery.isPending}
                        value={selectedRepoFullName}
                        onChange={(e) => {
                          const picked = fetchedRepos.find((r) => r.fullName === e.target.value);
                          if (!picked) return;
                          setOwner(picked.owner);
                          handleRepoChange(picked.repo);
                          setDefaultBranch(picked.defaultBranch);
                          testConn.reset();
                        }}
                        className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                      >
                        <option value="">
                          {!githubInstallationId
                            ? "Select an installation first…"
                            : reposQuery.isPending
                              ? "Loading repositories…"
                              : "Select a repository…"}
                        </option>
                        {isEdit && selectedRepoFullName && !hasSelectedRepoInList && (
                          <option value={selectedRepoFullName}>
                            {selectedRepoFullName} ({defaultBranch})
                          </option>
                        )}
                        {fetchedRepos.map((r) => (
                          <option key={r.id} value={r.fullName}>
                            {r.fullName} ({r.defaultBranch})
                          </option>
                        ))}
                      </select>
                      {reposQuery.isError && (
                        <p role="alert" className="mt-1 text-xs text-red-600">{reposQuery.error.message}</p>
                      )}
                    </Field>
                  </div>

                  {connectInstallError && (
                    <p role="alert" className="text-xs text-red-600">
                      {connectInstallError}
                    </p>
                  )}

                  <div className="border-t border-border/70 pt-2.5">{testConnectionSection}</div>
                </div>
              )}
            </div>
          )}

          <Field
            label="Display name"
            htmlFor="pf-name"
            hint="Optional. Defaults to owner/repo."
          >
            <Input
              id="pf-name"
              data-testid="project-name-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={selectedRepoFullName || "My SaaS App"}
            />
          </Field>
          <Field
            label="Slug"
            htmlFor="pf-slug"
            hint={isEdit ? "Slug cannot be changed after creation." : "Lowercase kebab-case URL identifier (auto-derived from repo)."}
          >
            <Input
              id="pf-slug"
              data-testid="project-slug-input"
              value={slug}
              disabled={isEdit}
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(e.target.value.toLowerCase());
              }}
              placeholder="my-project"
              className="font-mono text-xs"
            />
            {slugValidation && !slugValidation.success && (
              <p role="alert" className="mt-1 text-xs text-red-600">{slugValidation.error.issues[0]?.message}</p>
            )}
          </Field>

          {!githubAppEnabled && (
            <>
              <Field label="GitHub owner" htmlFor="pf-owner" required>
                <Input
                  id="pf-owner"
                  data-testid="project-owner-input"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                  placeholder="octocat"
                  className="font-mono text-xs"
                />
              </Field>
              <Field label="GitHub repo" htmlFor="pf-repo" required>
                <Input
                  id="pf-repo"
                  data-testid="project-repo-input"
                  value={repo}
                  onChange={(e) => handleRepoChange(e.target.value)}
                  placeholder="hello-world"
                  className="font-mono text-xs"
                />
              </Field>
            </>
          )}

          <Field label="Default branch" htmlFor="pf-branch" required>
            <Input
              id="pf-branch"
              data-testid="project-branch-input"
              value={defaultBranch}
              onChange={(e) => setDefaultBranch(e.target.value)}
              placeholder="main"
              aria-invalid={!defaultBranchValid}
              className="font-mono text-xs"
            />
            {!defaultBranchValid && (
              <p role="alert" className="mt-1 text-xs text-red-600">
                Default branch is required.
              </p>
            )}
          </Field>
          <Field label={`Max concurrent tasks (1–${MAX_CONCURRENT_TASKS_LIMIT})`} htmlFor="pf-max-tasks">
            <Input
              id="pf-max-tasks"
              data-testid="project-max-tasks-input"
              type="number"
              min={1}
              max={MAX_CONCURRENT_TASKS_LIMIT}
              value={maxConcurrentTasks}
              aria-invalid={!concurrencyValid}
              onChange={(e) => setMaxConcurrentTasks(e.target.value)}
            />
            {!concurrencyValid && (
              <p role="alert" className="mt-1 text-xs text-red-600">
                Enter a whole number between 1 and {MAX_CONCURRENT_TASKS_LIMIT}.
              </p>
            )}
          </Field>

          {!githubAppEnabled && (
            <div className="sm:col-span-2 rounded-lg border border-border bg-secondary/30 p-3">
              {testConnectionSection}
            </div>
          )}
        </div>
      </Section>

      <Section
        title="Pipeline & Project Configuration (v3)"
        aside={
          <div className="flex items-center gap-2">
            {configResult.ok ? (
              <Badge variant="success" data-testid="project-config-status">
                Valid v3 config
              </Badge>
            ) : configResult.empty ? (
              <Badge variant="secondary" data-testid="project-config-status">
                Config required
              </Badge>
            ) : (
              <Badge variant="destructive" data-testid="project-config-status">
                Invalid config
              </Badge>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <div
            data-testid="config-agent-prompt-card"
            className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/30 p-3.5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />
                  <span>Generate Config with Your Coding Agent</span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Copy this prompt (includes schema rules and a generic reference config) into your coding agent inside your repository, then paste the generated JSON below.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="copy-config-agent-prompt-btn"
                onClick={() => void handleCopyAgentPrompt()}
              >
                {promptCopy.state === "copied" ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden />
                )}
                {promptCopy.state === "copied" ? "Copied Prompt" : "Copy Agent Prompt"}
              </Button>
            </div>
            {promptCopy.state === "failed" && (
              <p role="alert" className="text-xs text-red-600">
                {COPY_FAILED_HINT}
              </p>
            )}
            <details className="text-xs">
              <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                Preview agent prompt &amp; config reference
              </summary>
              <pre
                data-testid="config-agent-prompt-preview"
                className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-3 font-mono text-[11px] leading-relaxed text-foreground"
              >
                {agentConfigPrompt}
              </pre>
            </details>
          </div>

          {configResult.ok && <ConfigSummaryPreview config={configResult.config} />}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Developer Model"
              htmlFor="pf-model-developer"
              hint="Synced with agent.models.developer in the Config JSON below."
            >
              <select
                id="pf-model-developer"
                data-testid="project-developer-model-select"
                disabled={!currentModels}
                value={currentModels?.developer ?? ""}
                onChange={(e) => handleAgentModelChange("developer", e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                {renderGroupedModelOptions(currentModels?.developer, availableModels, partitionedModels)}
              </select>
            </Field>
            <Field
              label="Fast Model"
              htmlFor="pf-model-fast"
              hint="Synced with agent.models.fast in the Config JSON below."
            >
              <select
                id="pf-model-fast"
                data-testid="project-fast-model-select"
                disabled={!currentModels}
                value={currentModels?.fast ?? ""}
                onChange={(e) => handleAgentModelChange("fast", e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              >
                {renderGroupedModelOptions(currentModels?.fast, availableModels, partitionedModels)}
              </select>
            </Field>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1.5" data-testid="project-starter-templates">
              <span className="text-xs font-medium text-muted-foreground">Quick Starter Templates:</span>
              {STARTER_TEMPLATES.map((tpl) => (
                <Button
                  key={tpl.id}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  title={tpl.description}
                  data-testid={`project-starter-template-${tpl.id}`}
                  onClick={() => {
                    setConfigJson(JSON.stringify(tpl.config, null, 2));
                    setValidationError(null);
                  }}
                >
                  {tpl.label}
                </Button>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="pf-config-json">Project Manifest JSON</Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="project-format-json-btn"
                  onClick={handleFormatJson}
                  disabled={configResult.empty || (!configResult.ok && Boolean(configResult.syntaxError))}
                >
                  <Wand2 className="h-3.5 w-3.5" aria-hidden /> Format JSON
                </Button>
              </div>
              <Textarea
                id="pf-config-json"
                data-testid="project-config-editor"
                value={configJson}
                onChange={(e) => {
                  setConfigJson(e.target.value);
                  setValidationError(null);
                }}
                placeholder='Choose a starter template above or paste your Project Manifest JSON here (e.g. { "version": 3, "components": [...], "pipeline": [...] })'
                rows={20}
                spellCheck={false}
                className="font-mono text-xs leading-5"
              />
            </div>
          </div>

          {!configResult.ok && !configResult.empty && (
            <div
              role="alert"
              data-testid="project-config-errors"
              className="flex flex-col gap-1 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700"
            >
              {configResult.syntaxError ? (
                <p>JSON syntax error: {configResult.syntaxError}</p>
              ) : (
                configResult.issues.map((issue, idx) => (
                  <p key={`${issue.path}-${idx}`}>
                    <span className="font-mono font-semibold">{issue.path}</span>: {issue.message}
                  </p>
                ))
              )}
            </div>
          )}
        </div>
      </Section>

      <Section
        id="secrets"
        title="Write-Only Encrypted Secrets"
        aside={
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <KeyRound className="h-3.5 w-3.5" aria-hidden /> Encrypted with AES-256-GCM
          </span>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            Reference secrets in config commands, env files, providers, or deploy targets using{" "}
            <span className="font-mono">${"{{ secrets.NAME }}"}</span>. Values are encrypted at rest and never returned in full.
          </p>

          {orgSecrets.length > 0 && (
            <div className="rounded-lg border border-border bg-secondary/30 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  Inherited from organization ({orgSecrets.length})
                </span>
                <Link to="/settings/org" className="text-blue-700 hover:underline">
                  Manage org secrets
                </Link>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {orgSecrets.map((sec) => (
                  <Badge key={sec.name} variant="info" className="font-mono text-[10px]">
                    {sec.name} ({sec.hint})
                  </Badge>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] text-muted-foreground">
                Already available to tasks in this project. Adding a secret with the same name below overrides the org value for this project only.
              </p>
            </div>
          )}

          {missingSecretRefs.length > 0 && (
            <div
              role="alert"
              data-testid="missing-secrets-warning"
              className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
            >
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />
                <span>Missing secrets referenced in config ({missingSecretRefs.length})</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {missingSecretRefs.map((refName) => (
                  <button
                    key={refName}
                    type="button"
                    onClick={() => prefillSecretName(refName)}
                    className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                    title={`Pre-fill ${refName} below`}
                  >
                    <Plus className="h-3 w-3" aria-hidden /> {refName}
                  </button>
                ))}
              </div>
            </div>
          )}

          {isEdit && existingSecrets.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border bg-secondary/50 text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                    <th className="px-3 py-2 font-semibold">Name</th>
                    <th className="px-3 py-2 font-semibold">Saved hint</th>
                    <th className="px-3 py-2 font-semibold">Updated</th>
                    <th className="px-3 py-2 text-right font-semibold">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {existingSecrets.map((secret) => (
                    <tr key={secret.name}>
                      <td className="px-3 py-2 font-mono font-medium">
                        {secret.name}{" "}
                        {orgSecretNames.has(secret.name) && (
                          <Badge variant="warning" className="ml-1 text-[10px]">
                            Overrides org
                          </Badge>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-muted-foreground">{secret.hint}</td>
                      <td className="px-3 py-2 text-muted-foreground">{formatDateTime(secret.updatedAt)}</td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => prefillSecretName(secret.name)}
                            title={`Rotate ${secret.name}`}
                          >
                            Rotate
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={deleteSecret.isPending || upsertSecret.isPending}
                            onClick={() => {
                              setSecretError(null);
                              setConfirmRequest({
                                title: "Delete project secret",
                                description: (
                                  <>
                                    Permanently delete{" "}
                                    <span className="font-mono font-medium text-foreground">{secret.name}</span> from this
                                    project? Tasks and previews that reference it will fail until it is set again
                                    {orgSecretNames.has(secret.name) ? " (the organization secret of the same name applies instead)" : ""}
                                    . This cannot be undone.
                                  </>
                                ),
                                confirmLabel: "Delete secret",
                                pendingLabel: "Deleting…",
                                run: () => deleteSecret.mutateAsync(secret.name),
                              });
                            }}
                            aria-label={`Delete secret ${secret.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-red-600" aria-hidden />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {!isEdit && draftSecrets.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {draftSecrets.map((row) => (
                <li key={row.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-1.5 text-xs">
                  <div className="flex items-center gap-3">
                    <span className="font-mono font-medium">{row.name}</span>
                    <span className="font-mono text-muted-foreground">
                      {row.value.length <= 4 ? "****" : `••••${row.value.slice(-4)}`}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setDraftSecrets((prev) => prev.filter((r) => r.id !== row.id))}
                    aria-label={`Remove staged secret ${row.name}`}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-red-600" aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="grid items-end gap-2 sm:grid-cols-[14rem_1fr_auto]">
            <Field label={isEdit ? "Add or rotate secret" : "Secret name"} htmlFor="pf-sec-name">
              <Input
                id="pf-sec-name"
                data-testid="project-secret-name-input"
                value={newSecretName}
                onChange={(e) => setNewSecretName(e.target.value)}
                onKeyDown={handleSecretKeyDown}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="NPM_TOKEN"
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Secret value" htmlFor="pf-sec-val">
              <Input
                ref={secretValueInputRef}
                id="pf-sec-val"
                data-testid="project-secret-value-input"
                type="password"
                autoComplete="off"
                value={newSecretValue}
                onChange={(e) => setNewSecretValue(e.target.value)}
                onKeyDown={handleSecretKeyDown}
                placeholder="Paste secret value"
                className="font-mono text-xs"
              />
            </Field>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="project-secret-save-btn"
              disabled={!newSecretName.trim() || !newSecretValue || upsertSecret.isPending}
              onClick={saveSecret}
            >
              <Plus aria-hidden /> {isEdit ? (upsertSecret.isPending ? "Saving…" : "Save secret") : "Stage secret"}
            </Button>
          </div>
          {hasUnsavedSecret && (
            <p className="flex flex-wrap items-center gap-2 text-[11px] text-amber-800" data-testid="project-secret-unsaved-hint">
              <span>
                Not saved yet. Press Enter or click {isEdit ? "Save secret" : "Stage secret"} to keep it.
              </span>
              <button
                type="button"
                onClick={discardSecretDraft}
                className="font-medium underline underline-offset-2 hover:text-amber-950"
                data-testid="project-secret-discard-btn"
              >
                Discard
              </button>
            </p>
          )}
          {secretError && (
            <p role="alert" className="text-xs text-red-600">
              {secretError}
            </p>
          )}
        </div>
      </Section>

      {(validationError || props.submitError) && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {validationError ?? props.submitError}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {props.onCancel && (
          <Button
            type="button"
            variant="outline"
            disabled={props.submitting}
            onClick={() => {
              const cancel = props.onCancel;
              if (!cancel) return;
              if (!hasUnsavedSecret) {
                cancel();
                return;
              }
              setConfirmRequest({
                title: "Discard unsaved secret?",
                description: "A secret name or value is typed in but has not been saved. Cancelling discards it.",
                confirmLabel: "Discard and cancel",
                run: async () => {
                  discardSecretDraft();
                  cancel();
                },
              });
            }}
          >
            Cancel
          </Button>
        )}
        <Button type="submit" data-testid="project-submit-btn" disabled={!canSubmit}>
          {props.submitting ? (isEdit ? "Saving…" : "Creating…") : isEdit ? "Save changes" : "Create Project"}
        </Button>
      </div>
      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} testId="project-form-confirm" />
    </form>
  );
}

function ConfigSummaryPreview({ config }: { config: ProjectConfigV3 }) {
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

function renderGroupedModelOptions(
  currentModelId: string | undefined,
  availableModels: readonly AvailableModel[],
  grouped: PartitionedModels,
) {
  return (
    <>
      {currentModelId && !availableModels.some((m) => m.id === currentModelId) && (
        <option value={currentModelId}>{currentModelId} (Custom)</option>
      )}
      {grouped.go.length > 0 && (
        <optgroup label="OpenCode Go">
          {grouped.go.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label} (Go)
            </option>
          ))}
        </optgroup>
      )}
      {grouped.free.length > 0 && (
        <optgroup label="Free Models">
          {grouped.free.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label} (Free)
            </option>
          ))}
        </optgroup>
      )}
      {grouped.paid.length > 0 && (
        <optgroup label="OpenCode Zen (Pay-as-you-go)">
          {grouped.paid.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

function Field({
  label,
  htmlFor,
  hint,
  required,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: string;
  required?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <Label htmlFor={htmlFor} className="text-xs font-medium">
        {label}
        {required && <span className="ml-0.5 text-red-600">*</span>}
      </Label>
      {children}
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

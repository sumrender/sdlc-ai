import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DEFAULT_MAX_CONCURRENT_TASKS,
  MAX_CONCURRENT_TASKS_LIMIT,
  ProjectSlugSchema,
  extractSecretRefs,
  slugifyProject,
  type CreateProjectInputRaw,
  type ProjectSettings,
  type SecretMeta,
  type UpdateProjectInputRaw,
} from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { ConfigManifestEditor } from "~/components/project-form/ConfigManifestEditor";
import { parseConfigJson } from "~/components/project-form/config-json";
import { Field } from "~/components/project-form/Field";
import {
  GitHubRepoSection,
  TestConnectionPanel,
  type GitHubInstallationRepo,
} from "~/components/project-form/GitHubRepoSection";
import { ProjectSecretsSection } from "~/components/project-form/ProjectSecretsSection";
import { useProjectSecretsDraft } from "~/components/project-form/use-project-secrets-draft";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { Input } from "~/components/ui/input";
import { useAuthMe } from "~/lib/auth-query";
import { useOrgSecrets } from "~/lib/org-query";
import { useTestProjectConnection } from "~/lib/settings-query";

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

  const [configJson, setConfigJson] = useState<string>(() =>
    initialProject ? JSON.stringify(initialProject.config, null, 2) : "",
  );

  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  const authMe = useAuthMe();
  const activeOrgId = authMe.data?.activeOrg.id;
  const githubAppEnabled = authMe.data?.githubAppEnabled ?? false;
  const activeRole = authMe.data?.activeOrg.role;
  const isOrgAdmin = activeRole === "owner" || activeRole === "admin";

  const orgSecretsQuery = useOrgSecrets(activeOrgId, Boolean(activeOrgId) && !isEdit);

  const testConn = useTestProjectConnection();
  const clearValidationError = useCallback(() => setValidationError(null), []);
  const secrets = useProjectSecretsDraft({
    isEdit,
    projectId: initialProject?.id,
    projectSlug: initialProject?.slug,
    onUnsavedSecretChange: props.onUnsavedSecretChange,
    onClearValidationError: clearValidationError,
  });
  const { draftSecrets, hasUnsavedSecret, newSecretName, setSecretError, discardSecretDraft } = secrets;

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

  const handleRepoChange = (nextRepo: string) => {
    setRepo(nextRepo);
    setValidationError(null);
    if (!isEdit && !slugTouched) {
      setSlug(nextRepo.trim() ? slugifyProject(nextRepo) : "");
    }
  };

  const handleConfigJsonChange = (nextJson: string) => {
    setConfigJson(nextJson);
    setValidationError(null);
  };

  const handleInstallationChange = (nextId: string | null) => {
    setGithubInstallationId(nextId);
    setValidationError(null);
    testConn.reset();
    if (!isEdit) {
      setOwner("");
      handleRepoChange("");
    }
  };

  const handleRepoPicked = (picked: GitHubInstallationRepo) => {
    setOwner(picked.owner);
    handleRepoChange(picked.repo);
    setDefaultBranch(picked.defaultBranch);
    testConn.reset();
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

  const testConnection = (
    <TestConnectionPanel
      testConn={testConn}
      owner={owner}
      repo={repo}
      githubAppEnabled={githubAppEnabled}
      githubInstallationId={githubInstallationId}
      selectedRepoFullName={selectedRepoFullName}
      projectId={initialProject?.id}
    />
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
            <GitHubRepoSection
              activeOrgId={activeOrgId}
              isEdit={isEdit}
              isOrgAdmin={isOrgAdmin}
              projectSlug={initialProject?.slug}
              githubInstallationId={githubInstallationId}
              onAutoSelectInstallation={setGithubInstallationId}
              onInstallationChange={handleInstallationChange}
              onRepoPicked={handleRepoPicked}
              selectedRepoFullName={selectedRepoFullName}
              defaultBranch={defaultBranch}
              testConnection={testConnection}
            />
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
              {testConnection}
            </div>
          )}
        </div>
      </Section>

      <ConfigManifestEditor
        configJson={configJson}
        configResult={configResult}
        onConfigJsonChange={handleConfigJsonChange}
        owner={owner}
        repo={repo}
        defaultBranch={defaultBranch}
        projectId={initialProject?.id}
        hydrated={hydrated}
      />

      <ProjectSecretsSection
        secrets={secrets}
        existingSecrets={existingSecrets}
        orgSecrets={orgSecrets}
        orgSecretNames={orgSecretNames}
        missingSecretRefs={missingSecretRefs}
        onRequestConfirm={setConfirmRequest}
      />

      {(validationError || props.submitError) && (
        <ErrorBanner className="rounded-lg text-sm">{validationError ?? props.submitError}</ErrorBanner>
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

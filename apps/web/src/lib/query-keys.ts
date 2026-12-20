export const LAST_PROJECT_STORAGE_KEY = "sdlc:lastProjectSlug";

export const authMeQueryKey = ["auth-me"] as const;
export const orgsQueryKey = ["orgs"] as const;
export const orgDetailQueryKey = (orgId: string) => ["org", orgId] as const;
export const orgMembersQueryKey = (orgId: string) => ["org-members", orgId] as const;
export const orgInvitationsQueryKey = (orgId: string) => ["org-invitations", orgId] as const;
export const orgSecretsQueryKey = (orgId: string) => ["org-secrets", orgId] as const;
export const githubInstallationsQueryKey = (orgId: string) => ["github-installations", orgId] as const;
export const githubInstallationReposQueryKey = (orgId: string, instId: string) =>
  ["github-installation-repos", orgId, instId] as const;

export const projectsQueryKey = ["projects"] as const;
export const scopedProjectsQueryKey = (orgId?: string) =>
  orgId ? (["projects", orgId] as const) : projectsQueryKey;
/** Prefix matching every project-settings query (for broad invalidation). */
export const projectSettingsPrefixKey = ["project-settings"] as const;
export const projectSettingsQueryKey = (projectId: string) => ["project-settings", projectId] as const;
export const projectPreviewQueryKey = (projectId: string) => ["project-preview", projectId] as const;
export const projectGitHubWorkflowsQueryKey = (projectId: string) =>
  ["project-github-workflows", projectId] as const;

export const allTasksQueryKey = ["tasks"] as const;
export const scopedAllTasksQueryKey = (orgId?: string) =>
  orgId ? (["tasks", orgId] as const) : allTasksQueryKey;
export const tasksQueryKey = (projectId: string) => ["tasks", projectId] as const;

/** Prefix matching every single-task query (for broad invalidation). */
export const taskPrefixKey = ["task"] as const;
export const taskQueryKey = (taskId: string) => ["task", taskId] as const;
export const artifactTextQueryKey = (taskId: string, artifactId: string | undefined) =>
  ["artifact-text", taskId, artifactId] as const;

export const modelsQueryKey = (projectId?: string) =>
  projectId ? (["models", projectId] as const) : (["models"] as const);

export const mcpTokensQueryKey = ["mcp-tokens"] as const;
export const scopedMcpTokensQueryKey = (orgId?: string) =>
  orgId ? (["mcp-tokens", orgId] as const) : mcpTokensQueryKey;

export const mcpOAuthGrantsQueryKey = ["mcp-oauth-grants"] as const;
export const scopedMcpOAuthGrantsQueryKey = (orgId?: string) =>
  orgId ? (["mcp-oauth-grants", orgId] as const) : mcpOAuthGrantsQueryKey;

export const projectE2eRunsQueryKey = (projectId: string) => ["project-e2e-runs", projectId] as const;
export const e2eRunQueryKey = (runId: string) => ["e2e-run", runId] as const;
export const e2eRunLogsQueryKey = (runId: string) => ["e2e-run-logs", runId] as const;

/** `queryKey[0]` of the OAuth authorize-context query; survives session cache resets. */
export const OAUTH_CONTEXT_QUERY_KEY_ROOT = "oauth-authorize-context";
export const oauthContextQueryKey = (search: string) => [OAUTH_CONTEXT_QUERY_KEY_ROOT, search] as const;

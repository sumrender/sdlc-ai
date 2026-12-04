export const LAST_PROJECT_STORAGE_KEY = "sdlc:lastProjectSlug";

export const projectsQueryKey = ["projects"] as const;
export const projectSettingsQueryKey = (projectId: string) => ["project-settings", projectId] as const;
export const projectGitHubWorkflowsQueryKey = (projectId: string) =>
  ["project-github-workflows", projectId] as const;

export const allTasksQueryKey = ["tasks"] as const;
export const tasksQueryKey = (projectId: string) => ["tasks", projectId] as const;

export const taskQueryKey = (taskId: string) => ["task", taskId] as const;

export const modelsQueryKey = (projectId?: string) =>
  projectId ? (["models", projectId] as const) : (["models"] as const);

export const mcpTokensQueryKey = ["mcp-tokens"] as const;

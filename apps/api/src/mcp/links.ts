export interface OrgLinks {
  orgSettingsUrl: string;
  orgSecretsUrl: string;
  mcpSettingsUrl: string;
}

export interface ProjectLinks extends OrgLinks {
  projectUrl: string;
  settingsUrl: string;
  secretsUrl: string;
  githubAppUrl: string;
}

export interface TaskLinks {
  taskUrl: string;
  decisionUrl: string;
  reviewsUrl: string;
}

export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function buildOrgLinks(controlPlaneUrl: string): OrgLinks {
  const base = normalizeBaseUrl(controlPlaneUrl);
  return {
    orgSettingsUrl: `${base}/settings/org`,
    orgSecretsUrl: `${base}/settings/org#secrets`,
    mcpSettingsUrl: `${base}/settings/mcp`,
  };
}

export function buildProjectLinks(controlPlaneUrl: string, slug: string): ProjectLinks {
  const base = normalizeBaseUrl(controlPlaneUrl);
  const encodedSlug = encodeURIComponent(slug);
  return {
    ...buildOrgLinks(base),
    projectUrl: `${base}/projects/${encodedSlug}`,
    settingsUrl: `${base}/projects/${encodedSlug}/settings`,
    secretsUrl: `${base}/projects/${encodedSlug}/settings?action=edit-secrets#secrets`,
    githubAppUrl: `${base}/projects/${encodedSlug}/settings#github-app`,
  };
}

export function buildTaskLinks(controlPlaneUrl: string, taskId: string): TaskLinks {
  const base = normalizeBaseUrl(controlPlaneUrl);
  const encodedId = encodeURIComponent(taskId);
  return {
    taskUrl: `${base}/tasks/${encodedId}`,
    decisionUrl: `${base}/tasks/${encodedId}#decision`,
    reviewsUrl: `${base}/tasks/${encodedId}#reviews`,
  };
}

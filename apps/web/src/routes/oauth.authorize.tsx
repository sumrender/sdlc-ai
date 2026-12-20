import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { AlertTriangle, CheckCircle2, Loader2, Plug, ShieldCheck, XCircle } from "lucide-react";
import { MCP_TOKEN_ROLES, type McpTokenRole } from "@sdlc-ai/shared";
import { BrandMark } from "~/components/BrandMark";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { useApi } from "~/lib/api-context";
import { resetClientSessionCache, useAuthMe } from "~/lib/auth-query";
import { authMeQueryKey } from "~/lib/query-keys";
import { useProjectsQuery } from "~/lib/settings-query";
import { cn } from "~/lib/utils";

interface OAuthAuthorizeSearch {
  client_id?: string;
  redirect_uri?: string;
  response_type?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

const OAUTH_CONTEXT_QUERY_KEY = "oauth-authorize-context";

export const Route = createFileRoute("/oauth/authorize")({
  validateSearch: (search: Record<string, unknown>): OAuthAuthorizeSearch => ({
    client_id: asOptionalString(search.client_id),
    redirect_uri: asOptionalString(search.redirect_uri),
    response_type: asOptionalString(search.response_type),
    code_challenge: asOptionalString(search.code_challenge),
    code_challenge_method: asOptionalString(search.code_challenge_method),
    state: asOptionalString(search.state),
    scope: asOptionalString(search.scope),
    resource: asOptionalString(search.resource),
  }),
  component: OAuthAuthorizePage,
});

const ROLE_LABELS: Record<McpTokenRole, { label: string; summary: string }> = {
  read: {
    label: "Read",
    summary: "Inspect projects, config schema, tasks, status, previews, logs, artifacts, and E2E runs.",
  },
  write: {
    label: "Write",
    summary: "Read access + create/start/pause/resume/steer/retry/delete tasks, manage previews & E2E runs.",
  },
  admin: {
    label: "Admin",
    summary: "Write access + register/update/archive/restore/delete projects (requires All projects scope for register_project).",
  },
};

function OAuthAuthorizePage() {
  const search = Route.useSearch();
  const { client } = useApi();
  const queryClient = useQueryClient();
  const authMe = useAuthMe();
  const projectsQuery = useProjectsQuery({ enabled: Boolean(authMe.data) });

  const searchParams = useMemo(() => {
    const p = new URLSearchParams();
    if (search.client_id) p.set("client_id", search.client_id);
    if (search.redirect_uri) p.set("redirect_uri", search.redirect_uri);
    if (search.response_type) p.set("response_type", search.response_type);
    if (search.code_challenge) p.set("code_challenge", search.code_challenge);
    if (search.code_challenge_method) p.set("code_challenge_method", search.code_challenge_method);
    if (search.state) p.set("state", search.state);
    if (search.scope) p.set("scope", search.scope);
    if (search.resource) p.set("resource", search.resource);
    return p;
  }, [search]);

  const contextQuery = useQuery({
    queryKey: [OAUTH_CONTEXT_QUERY_KEY, searchParams.toString()],
    queryFn: () => client.getOAuthAuthorizeContext(searchParams),
    enabled: Boolean(authMe.data),
    retry: false,
  });

  const [selectedOrgId, setSelectedOrgId] = useState<string>("");
  const [role, setRole] = useState<McpTokenRole>("write");
  const [roleInitialized, setRoleInitialized] = useState(false);
  // `null` means "not chosen yet": derived from org role & loaded projects so
  // members default to project-scoped access instead of hitting a 403 on submit.
  const [scopeChoice, setScopeChoice] = useState<"all" | "specific" | null>(null);
  const [projectChoice, setProjectChoice] = useState<string[] | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // The grant is issued for the session's active organization, so the
  // selection follows it, including when another tab switches organization.
  const activeOrgId = authMe.data?.activeOrg.id;
  const previousActiveOrgId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activeOrgId) return;
    setSelectedOrgId(activeOrgId);
    if (previousActiveOrgId.current && previousActiveOrgId.current !== activeOrgId) {
      // Project choices belong to the previous organization.
      setScopeChoice(null);
      setProjectChoice(null);
    }
    previousActiveOrgId.current = activeOrgId;
  }, [activeOrgId]);

  useEffect(() => {
    if (contextQuery.data && !roleInitialized) {
      setRole(contextQuery.data.requestedRole);
      setRoleInitialized(true);
    }
  }, [contextQuery.data, roleInitialized]);

  const selectedOrg = useMemo(() => {
    const orgs = authMe.data?.orgs ?? [];
    return orgs.find((o) => o.id === selectedOrgId) ?? authMe.data?.activeOrg ?? null;
  }, [authMe.data, selectedOrgId]);

  const isMemberOnly = selectedOrg?.role === "member";
  const projects = projectsQuery.data ?? [];
  const selectableProjects = useMemo(() => projects.filter((p) => p.archivedAt === null), [projects]);
  const scopeAll = isMemberOnly ? false : (scopeChoice ?? "all") === "all";
  const defaultProjectId = selectableProjects[0]?.id;
  const selectedProjectIds = projectChoice ?? (isMemberOnly && defaultProjectId ? [defaultProjectId] : []);
  const setScopeAll = (all: boolean) => setScopeChoice(all ? "all" : "specific");

  useEffect(() => {
    if (isMemberOnly && role === "admin") {
      setRole("write");
    }
  }, [isMemberOnly, role]);

  const switchOrgMutation = useMutation({
    mutationFn: (orgId: string) => client.switchOrg({ orgId }),
    onSuccess: async (updatedMe) => {
      // Choosing an organization here switches the session's active
      // organization for every tab. Drop everything cached for the previous
      // one (keeping this page's own authorization request) and tell the other
      // tabs, exactly like the sidebar organization switcher does.
      setActionError(null);
      await resetClientSessionCache(queryClient, { keep: [OAUTH_CONTEXT_QUERY_KEY] });
      queryClient.setQueryData(authMeQueryKey, updatedMe);
      setSelectedOrgId(updatedMe.activeOrg.id);
      setScopeChoice(null);
      setProjectChoice(null);
    },
    onError: (err) => {
      // The session is still on the previous organization: show that one again
      // so the consent cannot be approved against an organization that is not active.
      setSelectedOrgId(authMe.data?.activeOrg.id ?? "");
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const approveMutation = useMutation({
    mutationFn: () => {
      if (!contextQuery.data || !selectedOrg) {
        throw new Error("Authorization request is incomplete.");
      }
      if (!search.code_challenge || search.code_challenge_method !== "S256") {
        throw new Error("PKCE code_challenge (S256) is required.");
      }
      return client.approveOAuthAuthorize({
        clientId: contextQuery.data.clientId,
        redirectUri: contextQuery.data.redirectUri,
        codeChallenge: search.code_challenge,
        codeChallengeMethod: "S256",
        state: contextQuery.data.state ?? undefined,
        resource: contextQuery.data.resource ?? undefined,
        orgId: selectedOrg.id,
        role,
        projectIds: scopeAll ? null : selectedProjectIds,
      });
    },
    onSuccess: (res) => {
      window.location.assign(res.redirectUrl);
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const handleDeny = () => {
    if (!contextQuery.data?.redirectUri) return;
    try {
      const target = new URL(contextQuery.data.redirectUri);
      target.searchParams.set("error", "access_denied");
      if (contextQuery.data.state) {
        target.searchParams.set("state", contextQuery.data.state);
      }
      window.location.assign(target.toString());
    } catch {
      setActionError("Invalid redirect URI");
    }
  };

  const toggleProject = (projectId: string) => {
    setProjectChoice(
      selectedProjectIds.includes(projectId)
        ? selectedProjectIds.filter((id) => id !== projectId)
        : [...selectedProjectIds, projectId],
    );
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="flex w-full max-w-lg flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2.5">
            <BrandMark size="lg" />
            <div>
              <h1 className="text-xl font-medium tracking-[-0.025em] text-foreground">Authorize MCP Client</h1>
              <p className="text-xs text-muted-foreground">OAuth 2.1 + PKCE access request</p>
            </div>
          </div>
          {authMe.data && (
            <Badge variant="outline" className="font-mono text-[11px]">
              @{authMe.data.user.githubLogin}
            </Badge>
          )}
        </div>

        <Section
          title="Connection Request"
          aside={
            <Badge variant="info" className="text-[10px]">
              <Plug className="mr-1 h-3 w-3" aria-hidden /> MCP
            </Badge>
          }
        >
          {contextQuery.isPending && (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              <span>Validating OAuth authorization request…</span>
            </div>
          )}

          {contextQuery.isError && (
            <div className="flex flex-col gap-3">
              <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <div>
                  <p className="font-semibold">Invalid authorization request</p>
                  <p className="mt-0.5">
                    {contextQuery.error instanceof Error ? contextQuery.error.message : String(contextQuery.error)}
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <Button asChild variant="outline" size="sm">
                  <Link to="/">Back to dashboard</Link>
                </Button>
              </div>
            </div>
          )}

          {contextQuery.data && selectedOrg && (
            <div className="flex flex-col gap-4">
              <div className="rounded-md border border-border bg-secondary/30 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{contextQuery.data.clientName}</span>
                  <span className="min-w-0 truncate font-mono text-[10px] text-muted-foreground">{contextQuery.data.clientId}</span>
                </div>
                <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                  Callback: {contextQuery.data.redirectUri}
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="oauth-org-select">Organization</Label>
                <select
                  id="oauth-org-select"
                  value={selectedOrg.id}
                  disabled={switchOrgMutation.isPending}
                  onChange={(e) => {
                    const nextOrgId = e.target.value;
                    setSelectedOrgId(nextOrgId);
                    if (nextOrgId !== authMe.data?.activeOrg.id) {
                      switchOrgMutation.mutate(nextOrgId);
                    }
                  }}
                  className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {(authMe.data?.orgs ?? []).map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} ({o.slug}) — {o.role}
                    </option>
                  ))}
                </select>
                {(authMe.data?.orgs.length ?? 0) > 1 && (
                  <p className="text-[11px] text-muted-foreground">
                    Changing organization also switches your active session organization across open tabs.
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <Label id="oauth-role-label">Permission Role</Label>
                <div role="group" aria-labelledby="oauth-role-label" className="grid grid-cols-1 gap-2">
                  {MCP_TOKEN_ROLES.map((r) => {
                    const info = ROLE_LABELS[r];
                    const active = role === r;
                    const disabled = r === "admin" && isMemberOnly;
                    return (
                      <button
                        key={r}
                        type="button"
                        aria-pressed={active}
                        disabled={disabled}
                        onClick={() => setRole(r)}
                        className={cn(
                          "flex flex-col items-start rounded-md border px-3 py-2 text-left transition-colors",
                          disabled
                            ? "cursor-not-allowed border-border bg-secondary/20 opacity-50"
                            : active
                              ? "border-primary bg-primary/5"
                              : "border-border hover:bg-secondary/40",
                        )}
                      >
                        <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                          {info.label}
                          {disabled && (
                            <span className="text-[10px] font-normal text-muted-foreground">
                              (Requires org admin or owner)
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 text-[11px] text-muted-foreground">{info.summary}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label id="oauth-scope-label">Project Scope</Label>
                <div role="group" aria-labelledby="oauth-scope-label" className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={scopeAll ? "default" : "outline"}
                    aria-pressed={scopeAll}
                    disabled={isMemberOnly}
                    title={isMemberOnly ? "Requires org admin or owner" : undefined}
                    onClick={() => setScopeAll(true)}
                  >
                    All projects
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={!scopeAll ? "default" : "outline"}
                    aria-pressed={!scopeAll}
                    disabled={selectableProjects.length === 0 && !isMemberOnly}
                    onClick={() => setScopeAll(false)}
                  >
                    Specific projects
                  </Button>
                </div>
                {isMemberOnly && (
                  <p className="text-[11px] text-muted-foreground">
                    {selectableProjects.length === 0 && !projectsQuery.isPending
                      ? "Members can only authorize project-scoped access, and this organization has no active projects yet."
                      : "Members can only authorize project-scoped access. All projects requires org admin or owner."}
                  </p>
                )}
                {role === "admin" && !scopeAll && (
                  <p className="text-[11px] text-amber-700">
                    Note: <code className="font-mono">register_project</code> requires an unrestricted{" "}
                    <strong>All projects</strong> admin grant.
                  </p>
                )}
                {!scopeAll && (
                  projectsQuery.isPending ? (
                    <div className="mt-1 flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      <span>Loading projects…</span>
                    </div>
                  ) : projectsQuery.isError ? (
                    <div
                      role="alert"
                      className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                    >
                      <span>
                        Could not load projects:{" "}
                        {projectsQuery.error instanceof Error ? projectsQuery.error.message : String(projectsQuery.error)}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void projectsQuery.refetch()}
                        disabled={projectsQuery.isFetching}
                      >
                        Retry
                      </Button>
                    </div>
                  ) : selectableProjects.length > 0 ? (
                    <div className="mt-1 max-h-36 overflow-y-auto rounded-md border border-border p-2">
                      {selectableProjects.map((p) => {
                        const checked = selectedProjectIds.includes(p.id);
                        return (
                          <label
                            key={p.id}
                            className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-secondary/50"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleProject(p.id)}
                              className="h-3.5 w-3.5 accent-primary"
                            />
                            <span className="truncate font-medium">{p.name}</span>
                            <span className="ml-auto font-mono text-[10px] text-muted-foreground">{p.slug}</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : null
                )}
                {!scopeAll &&
                  selectedProjectIds.length === 0 &&
                  !projectsQuery.isPending &&
                  !projectsQuery.isError &&
                  selectableProjects.length > 0 && (
                    <p className="text-[11px] text-amber-700">
                      Select at least one project to approve this connection.
                    </p>
                  )}
              </div>

              <div className="flex items-start gap-2 rounded-md border border-border bg-secondary/20 px-3 py-2 text-[11px] text-muted-foreground">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
                <span>
                  Encrypted secrets, GitHub App setup, and human-review approvals/PR merges remain strictly browser-only
                  and cannot be performed over MCP.
                </span>
              </div>

              {actionError && (
                <div role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>{actionError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button type="button" variant="outline" onClick={handleDeny} disabled={approveMutation.isPending}>
                  Deny
                </Button>
                <Button
                  type="button"
                  disabled={
                    approveMutation.isPending ||
                    switchOrgMutation.isPending ||
                    (!scopeAll && selectedProjectIds.length === 0)
                  }
                  onClick={() => {
                    setActionError(null);
                    approveMutation.mutate();
                  }}
                >
                  {approveMutation.isPending ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      Authorizing…
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                      Approve &amp; Connect
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  Ban,
  Check,
  Copy,
  KeyRound,
  Plug,
  Plus,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  MCP_TOKEN_ROLES,
  buildMcpSetupPrompt,
  type CreateMcpTokenInputRaw,
  type McpOAuthGrantDto,
  type McpTokenDto,
  type McpTokenRole,
  type OrgMemberRole,
  type ProjectSummary,
} from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { CopyButton } from "~/components/CopyButton";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { BE_ORIGIN } from "~/lib/api";
import { useApi } from "~/lib/api-context";
import { useAuthMe } from "~/lib/auth-query";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import {
  mcpOAuthGrantsQueryKey,
  mcpTokensQueryKey,
  scopedMcpOAuthGrantsQueryKey,
  scopedMcpTokensQueryKey,
} from "~/lib/query-keys";
import { useProjectsQuery } from "~/lib/settings-query";
import { formatDateTime } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

export const Route = createFileRoute("/settings/mcp")({
  component: McpAccessPage,
});

type ClientSnippetTab = "claude-code" | "cursor" | "opencode" | "generic";

const ROLE_DESCRIPTIONS: Record<McpTokenRole, { label: string; summary: string }> = {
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

const ROLE_BADGE_VARIANT: Record<McpTokenRole, "secondary" | "info" | "warning"> = {
  read: "secondary",
  write: "info",
  admin: "warning",
};

const EXPIRY_OPTIONS: Array<{ label: string; value: string }> = [
  { label: "Never expires", value: "never" },
  { label: "30 days", value: "30" },
  { label: "90 days", value: "90" },
  { label: "1 year (365 days)", value: "365" },
];

function computeDefaultMcpUrl(): string {
  if (BE_ORIGIN.startsWith("/")) {
    return "/mcp";
  }
  return `${BE_ORIGIN.replace(/\/+$/, "")}/mcp`;
}

function getTokenStatus(token: McpTokenDto): { label: "Active" | "Revoked" | "Expired"; variant: "success" | "destructive" | "secondary" } {
  if (token.revokedAt) {
    return { label: "Revoked", variant: "destructive" };
  }
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
    return { label: "Expired", variant: "secondary" };
  }
  return { label: "Active", variant: "success" };
}

function getGrantStatus(grant: McpOAuthGrantDto): { label: "Active" | "Revoked" | "Expired"; variant: "success" | "destructive" | "secondary" } {
  if (grant.revokedAt) {
    return { label: "Revoked", variant: "destructive" };
  }
  if (new Date(grant.refreshTokenExpiresAt).getTime() <= Date.now()) {
    return { label: "Expired", variant: "secondary" };
  }
  return { label: "Active", variant: "success" };
}

function buildClientSnippets(mcpUrl: string, rawToken: string | null) {
  const oauthClaudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}"`;
  const oauthClaudeJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const oauthCursorJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const oauthOpencodeJson = JSON.stringify(
    {
      mcp: {
        "sdlc-ai": {
          type: "remote",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  const tokenValue = rawToken ?? "<YOUR_MCP_TOKEN>";
  const claudeCli = `claude mcp add --transport http sdlc-ai "${mcpUrl}" \\\n  --header "Authorization: Bearer ${tokenValue}"`;
  const claudeJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const opencodeJson = JSON.stringify(
    {
      mcp: {
        "sdlc-ai": {
          type: "remote",
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenValue}`,
          },
        },
      },
    },
    null,
    2,
  );
  const initializePayload = JSON.stringify(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: {
          name: "curl",
          version: "1.0",
        },
      },
    },
    null,
    2,
  );
  const genericCurl = [
    `curl -sS -X POST "${mcpUrl}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Accept: application/json, text/event-stream" \\`,
    `  -H "Authorization: Bearer ${tokenValue}" \\`,
    `  -d '${initializePayload}'`,
  ].join("\n");

  return {
    oauthClaudeCli,
    oauthClaudeJson,
    oauthCursorJson,
    oauthOpencodeJson,
    claudeCli,
    claudeJson,
    cursorJson,
    opencodeJson,
    genericCurl,
  };
}

function McpAccessPage() {
  const authMe = useAuthMe();
  const activeOrg = authMe.data?.activeOrg;
  return <McpAccessPageContent key={activeOrg?.id ?? "none"} activeOrg={activeOrg} />;
}

function McpAccessPageContent({
  activeOrg,
}: {
  activeOrg?: { id: string; name: string; slug: string; role: OrgMemberRole };
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const projectsQuery = useProjectsQuery();
  const projects = projectsQuery.data ?? [];

  const tokensQuery = useQuery({
    queryKey: scopedMcpTokensQueryKey(activeOrg?.id),
    queryFn: () => client.listMcpTokens(),
  });

  const grantsQuery = useQuery({
    queryKey: scopedMcpOAuthGrantsQueryKey(activeOrg?.id),
    queryFn: () => client.listOAuthGrants(),
  });

  const [mcpUrl, setMcpUrl] = useState<string>(computeDefaultMcpUrl);
  useEffect(() => {
    if (BE_ORIGIN.startsWith("/") && typeof window !== "undefined") {
      setMcpUrl(`${window.location.origin}/mcp`);
    }
  }, []);

  const [createdToken, setCreatedToken] = useState<{ token: McpTokenDto; rawToken: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [authSnippetMode, setAuthSnippetMode] = useState<"oauth" | "bearer">("oauth");
  const [activeTab, setActiveTab] = useState<ClientSnippetTab>("claude-code");
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const setupPromptCopy = useCopyToClipboard();

  useEffect(() => {
    if (createdToken) {
      setAuthSnippetMode("bearer");
    }
  }, [createdToken]);

  const agentSetupPrompt = useMemo(
    () =>
      buildMcpSetupPrompt({
        mcpUrl,
        authMode: authSnippetMode,
        bearerToken: authSnippetMode === "bearer" ? (createdToken?.rawToken ?? null) : null,
        org: activeOrg ? { name: activeOrg.name, slug: activeOrg.slug } : null,
      }),
    [mcpUrl, authSnippetMode, createdToken, activeOrg],
  );

  const revokeMutation = useMutation({
    mutationFn: (tokenId: string) => client.revokeMcpToken(tokenId),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (tokenId: string) => client.deleteMcpToken(tokenId),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const revokeGrantMutation = useMutation({
    mutationFn: (grantId: string) => client.revokeOAuthGrant(grantId),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: mcpOAuthGrantsQueryKey });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const projectById = new Map<string, ProjectSummary>(projects.map((p) => [p.id, p]));
  const tokens = tokensQuery.data?.tokens ?? [];
  const grants = grantsQuery.data?.grants ?? [];
  const snippets = buildClientSnippets(mcpUrl, createdToken?.rawToken ?? null);

  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4 p-4 lg:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Plug className="h-3.5 w-3.5" aria-hidden />
            <span>Control Plane</span>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">MCP Access</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">Hosted Inbound MCP Server</h1>
            {activeOrg && (
              <Badge variant="outline" data-testid="mcp-active-org-badge" className="mt-1.5 font-mono text-[11px]">
                Org: {activeOrg.name} ({activeOrg.slug})
              </Badge>
            )}
          </div>
          <p className="mt-1 max-w-2xl text-[13px] text-muted-foreground">
            Connect Claude Code, Cursor, OpenCode, or any MCP client to inspect projects, queue and steer tasks, and
            manage ephemeral previews over Streamable HTTP. Tokens are scoped to the active organization.
          </p>
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" aria-hidden /> New MCP Token
        </Button>
      </header>

      {createdToken && (
        <div
          role="status"
          className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden />
              <div className="min-w-0">
                <p className="text-[13px] font-semibold">
                  Token &ldquo;{createdToken.token.name}&rdquo; created — copy it now
                </p>
                <p className="mt-0.5 text-xs text-amber-900">
                  This raw Bearer token is shown only once and is pre-filled in the setup snippets below until you
                  dismiss this banner.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCreatedToken(null)}
              aria-label="Dismiss token banner"
              className="rounded p-1 text-amber-800 hover:bg-amber-200/60"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code
              id="mcp-created-token-value"
              className="min-w-0 flex-1 select-all break-all rounded border border-amber-300 bg-white px-3 py-1.5 font-mono text-xs text-foreground"
            >
              {createdToken.rawToken}
            </code>
            <CopyButton value={createdToken.rawToken} label="Copy token" fallbackTargetId="mcp-created-token-value" />
          </div>
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {actionError}
        </div>
      )}

      <Section
        title="Setup MCP in Your Coding Agent"
        aside={
          <div className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5 text-[11px]">
            <button
              type="button"
              aria-pressed={authSnippetMode === "oauth"}
              onClick={() => setAuthSnippetMode("oauth")}
              className={cn(
                "whitespace-nowrap rounded px-2 py-0.5 font-medium transition-colors",
                authSnippetMode === "oauth"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              OAuth (Recommended)
            </button>
            <button
              type="button"
              aria-pressed={authSnippetMode === "bearer"}
              onClick={() => setAuthSnippetMode("bearer")}
              className={cn(
                "whitespace-nowrap rounded px-2 py-0.5 font-medium transition-colors",
                authSnippetMode === "bearer"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Static Token
            </button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[13px] text-foreground">
                Paste this single prompt into Claude Code, Cursor, Codex, OpenCode, or any agent. It configures the{" "}
                <code className="rounded bg-secondary px-1 py-0.5 font-mono text-xs">sdlc-ai</code> MCP connection,
                explains the full SDLC-AI pipeline and tools, and instructs the agent to audit{" "}
                <strong className="font-medium">all local dependencies</strong> (databases, caches, queues, migrations,
                and sidecars) before registering a repository.
              </p>
              {authSnippetMode === "bearer" && createdToken && (
                <p className="mt-1.5 text-xs text-amber-800">
                  Pre-filled with your newly created Bearer token{" "}
                  <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-[11px]">
                    {createdToken.token.tokenPrefix}…
                  </code>
                  .
                </p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              data-testid="copy-mcp-setup-prompt-btn"
              title={setupPromptCopy.state === "failed" ? COPY_FAILED_HINT : undefined}
              onClick={() => void setupPromptCopy.copy(agentSetupPrompt)}
              className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left sm:shrink-0 sm:whitespace-nowrap"
            >
              {setupPromptCopy.state === "copied" ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
              ) : (
                <Sparkles className="h-3.5 w-3.5" aria-hidden />
              )}
              {setupPromptCopy.state === "copied"
                ? "Prompt Copied"
                : setupPromptCopy.state === "failed"
                  ? "Copy failed"
                  : "Copy Prompt to Setup MCP in Your Agent"}
              {setupPromptCopy.state === "idle" && <Copy className="h-3.5 w-3.5 opacity-80" aria-hidden />}
            </Button>
          </div>
          {setupPromptCopy.state === "failed" && (
            <p role="alert" className="text-xs text-red-600">
              {COPY_FAILED_HINT} Expand &ldquo;Preview agent setup prompt&rdquo; below to copy it manually.
            </p>
          )}
          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              Preview agent setup prompt
            </summary>
            <pre
              data-testid="mcp-setup-prompt-preview"
              className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-white/10 bg-console p-3.5 font-mono text-[11px] leading-relaxed text-stone-100"
            >
              {agentSetupPrompt}
            </pre>
          </details>
        </div>
      </Section>

      <Section
        title="Streamable HTTP Endpoint"
        aside={
          <Badge variant="outline" className="font-mono text-[10px]">
            OAuth 2.1 + PKCE · Bearer Auth
          </Badge>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-secondary/40 px-3 py-2 font-mono text-xs">
            {mcpUrl}
          </code>
          <CopyButton value={mcpUrl} label="Copy URL" />
        </div>
        <p className="mt-2.5 text-xs text-muted-foreground">
          Supports <strong>1-click OAuth 2.1 + PKCE</strong> sign-in (with automatic discovery at{" "}
          <code className="break-all rounded bg-secondary px-1 py-0.5 font-mono">/.well-known/oauth-protected-resource</code>) as
          well as static <code className="rounded bg-secondary px-1 py-0.5 font-mono">sdlc_mcp_...</code> Bearer tokens
          for CI. Encrypted secrets and human-review approvals/merges remain strictly browser-only.
        </p>
      </Section>

      <Section
        title="Client Setup Snippets"
        aside={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5 text-[11px]">
              <button
                type="button"
                aria-pressed={authSnippetMode === "oauth"}
                onClick={() => setAuthSnippetMode("oauth")}
                className={cn(
                  "whitespace-nowrap rounded px-2 py-0.5 font-medium transition-colors",
                  authSnippetMode === "oauth"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                OAuth (Recommended)
              </button>
              <button
                type="button"
                aria-pressed={authSnippetMode === "bearer"}
                onClick={() => setAuthSnippetMode("bearer")}
                className={cn(
                  "whitespace-nowrap rounded px-2 py-0.5 font-medium transition-colors",
                  authSnippetMode === "bearer"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Static Token
              </button>
            </div>
            <div role="tablist" aria-label="MCP client setup snippets" className="flex flex-wrap items-center gap-1">
              {(
                [
                  ["claude-code", "Claude Code"],
                  ["cursor", "Cursor"],
                  ["opencode", "OpenCode"],
                  ["generic", "Generic HTTP"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === id}
                  onClick={() => setActiveTab(id)}
                  className={cn(
                    "whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    activeTab === id
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        }
      >
        {activeTab === "claude-code" && (
          <div className="flex min-w-0 max-w-full flex-col gap-4">
            <div className="min-w-0 max-w-full">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Terminal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  {authSnippetMode === "oauth" ? "CLI command (opens browser to sign in)" : "CLI command"}
                </p>
                <CopyButton value={authSnippetMode === "oauth" ? snippets.oauthClaudeCli : snippets.claudeCli} />
              </div>
              <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
                {authSnippetMode === "oauth" ? snippets.oauthClaudeCli : snippets.claudeCli}
              </pre>
            </div>
            <div className="min-w-0 max-w-full">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">
                  Or add to <code className="font-mono">.mcp.json</code>
                </p>
                <CopyButton value={authSnippetMode === "oauth" ? snippets.oauthClaudeJson : snippets.claudeJson} />
              </div>
              <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
                {authSnippetMode === "oauth" ? snippets.oauthClaudeJson : snippets.claudeJson}
              </pre>
            </div>
          </div>
        )}

        {activeTab === "cursor" && (
          <div className="min-w-0 max-w-full">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                Add to <code className="font-mono">.cursor/mcp.json</code> or{" "}
                <code className="font-mono">~/.cursor/mcp.json</code>
              </p>
              <CopyButton value={authSnippetMode === "oauth" ? snippets.oauthCursorJson : snippets.cursorJson} />
            </div>
            <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
              {authSnippetMode === "oauth" ? snippets.oauthCursorJson : snippets.cursorJson}
            </pre>
          </div>
        )}

        {activeTab === "opencode" && (
          <div className="min-w-0 max-w-full">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                Add to <code className="font-mono">opencode.json</code>
              </p>
              <CopyButton value={authSnippetMode === "oauth" ? snippets.oauthOpencodeJson : snippets.opencodeJson} />
            </div>
            <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
              {authSnippetMode === "oauth" ? snippets.oauthOpencodeJson : snippets.opencodeJson}
            </pre>
          </div>
        )}

        {activeTab === "generic" && (
          <div className="flex min-w-0 max-w-full flex-col gap-2.5">
            {authSnippetMode === "oauth" && (
              <p className="rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs text-muted-foreground">
                Generic HTTP curl snippets use a static Bearer token. For OAuth 2.1 + PKCE clients, configure the MCP
                endpoint URL above — clients auto-discover OAuth metadata at{" "}
                <code className="break-all rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">
                  /.well-known/oauth-protected-resource
                </code>
                .
              </p>
            )}
            <div className="min-w-0 max-w-full">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">Smoke test with curl (MCP initialize)</p>
                <CopyButton value={snippets.genericCurl} />
              </div>
              <pre className="min-w-0 max-w-full overflow-x-auto rounded-xl border border-white/10 bg-console p-3.5 font-mono text-xs leading-relaxed text-stone-100">
                {snippets.genericCurl}
              </pre>
            </div>
          </div>
        )}
      </Section>

      <Section title={`Connected OAuth Clients (${grants.length})`} flush>
        {grantsQuery.isLoading ? (
          <p className="p-4 text-xs text-muted-foreground">Loading connected OAuth clients...</p>
        ) : grantsQuery.error ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-xs text-red-600">
            <span>
              Failed to load OAuth clients:{" "}
              {grantsQuery.error instanceof Error ? grantsQuery.error.message : String(grantsQuery.error)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void grantsQuery.refetch()}
              disabled={grantsQuery.isFetching}
            >
              Retry
            </Button>
          </div>
        ) : grants.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">
            No OAuth clients authorized yet. Add the MCP URL above in Claude Code, Cursor, or OpenCode and sign in
            when prompted.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/30 text-[11px] font-medium text-muted-foreground">
                  <th className="px-4 py-2.5">Client</th>
                  <th className="px-4 py-2.5">Role</th>
                  <th className="px-4 py-2.5">Scope</th>
                  <th className="px-4 py-2.5">Refresh Expires</th>
                  <th className="px-4 py-2.5">Last Used</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {grants.map((g) => {
                  const status = getGrantStatus(g);
                  const isActive = status.label === "Active";
                  return (
                    <tr key={g.id} className="hover:bg-secondary/20">
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-foreground">{g.clientName}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">{g.clientId}</div>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant={ROLE_BADGE_VARIANT[g.role]}>{g.role}</Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        {g.projectIds === null ? (
                          <span className="text-muted-foreground">All projects</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {g.projectIds.map((pid) => {
                              const proj = projectById.get(pid);
                              return (
                                <Badge key={pid} variant="outline" className="font-mono text-[10px]">
                                  {proj ? proj.slug : pid.slice(0, 8)}
                                </Badge>
                              );
                            })}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">{formatDateTime(g.refreshTokenExpiresAt)}</td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {g.lastUsedAt ? formatDateTime(g.lastUsedAt) : "Never"}
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant={status.variant}>{status.label}</Badge>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {isActive && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={revokeGrantMutation.isPending}
                            onClick={() =>
                              setConfirm({
                                title: "Revoke OAuth grant",
                                description: (
                                  <>
                                    Revoke access for <span className="font-medium text-foreground">{g.clientName}</span>?
                                    The client is signed out immediately and has to be authorized again. This cannot be
                                    undone.
                                  </>
                                ),
                                confirmLabel: "Revoke grant",
                                pendingLabel: "Revoking…",
                                run: () => revokeGrantMutation.mutateAsync(g.id),
                              })
                            }
                          >
                            <Ban className="h-3.5 w-3.5" aria-hidden /> Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section
        title={`Static API Tokens (${tokens.length})`}
        aside={
          tokens.length > 0 ? (
            <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden /> Create Token
            </Button>
          ) : null
        }
        flush
      >
        {tokensQuery.isLoading ? (
          <p className="p-4 text-xs text-muted-foreground">Loading tokens...</p>
        ) : tokensQuery.error ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-xs text-red-600">
            <span>
              Failed to load MCP tokens:{" "}
              {tokensQuery.error instanceof Error ? tokensQuery.error.message : String(tokensQuery.error)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void tokensQuery.refetch()}
              disabled={tokensQuery.isFetching}
            >
              Retry
            </Button>
          </div>
        ) : tokens.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
            <KeyRound className="h-6 w-6 text-muted-foreground" aria-hidden />
            <p className="text-[13px] font-medium text-foreground">No MCP tokens yet</p>
            <p className="max-w-md text-xs text-muted-foreground">
              Create a Bearer token to connect Claude Code, Cursor, or OpenCode to this SDLC-AI control plane.
            </p>
            <Button size="sm" className="mt-1" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden /> New MCP Token
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-secondary/30 text-[11px] font-medium text-muted-foreground">
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Prefix</th>
                  <th className="px-4 py-2.5">Role</th>
                  <th className="px-4 py-2.5">Scope</th>
                  <th className="px-4 py-2.5">Expires</th>
                  <th className="px-4 py-2.5">Last Used</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {tokens.map((t) => {
                  const status = getTokenStatus(t);
                  const isActive = status.label === "Active";
                  return (
                    <tr key={t.id} className="hover:bg-secondary/20">
                      <td className="px-4 py-2.5 font-medium text-foreground">{t.name}</td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {t.tokenPrefix}…
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant={ROLE_BADGE_VARIANT[t.role]}>{t.role}</Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        {t.projectIds === null ? (
                          <span className="text-muted-foreground">All projects</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {t.projectIds.map((pid) => {
                              const proj = projectById.get(pid);
                              return (
                                <Badge key={pid} variant="outline" className="font-mono text-[10px]">
                                  {proj ? proj.slug : pid.slice(0, 8)}
                                </Badge>
                              );
                            })}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {t.expiresAt ? formatDateTime(t.expiresAt) : "Never"}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {t.lastUsedAt ? formatDateTime(t.lastUsedAt) : "Never"}
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge variant={status.variant}>{status.label}</Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center justify-end gap-1.5">
                          {isActive && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={revokeMutation.isPending}
                              onClick={() =>
                                setConfirm({
                                  title: "Revoke MCP token",
                                  description: (
                                    <>
                                      Revoke <span className="font-medium text-foreground">{t.name}</span> (
                                      <span className="font-mono">{t.tokenPrefix}…</span>)? Every client using it stops
                                      working immediately. A revoked token cannot be re-activated.
                                    </>
                                  ),
                                  confirmLabel: "Revoke token",
                                  pendingLabel: "Revoking…",
                                  run: () => revokeMutation.mutateAsync(t.id),
                                })
                              }
                            >
                              <Ban className="h-3.5 w-3.5" aria-hidden /> Revoke
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete token ${t.name}`}
                            disabled={deleteMutation.isPending}
                            onClick={() =>
                              setConfirm({
                                title: "Delete MCP token",
                                description: (
                                  <>
                                    Permanently delete <span className="font-medium text-foreground">{t.name}</span> (
                                    <span className="font-mono">{t.tokenPrefix}…</span>)?
                                    {isActive ? " Every client using it stops working immediately." : ""} This cannot be
                                    undone.
                                  </>
                                ),
                                confirmLabel: "Delete token",
                                pendingLabel: "Deleting…",
                                run: () => deleteMutation.mutateAsync(t.id),
                              })
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5 text-muted-foreground hover:text-red-600" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <CreateMcpTokenDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projects={projects}
        activeOrgRole={activeOrg?.role}
        onCreated={(res) => {
          setCreatedToken(res);
          setCreateOpen(false);
          void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} testId="mcp-confirm" />
    </div>
  );
}

function CreateMcpTokenDialog({
  open,
  onOpenChange,
  projects,
  activeOrgRole,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly ProjectSummary[];
  activeOrgRole?: OrgMemberRole;
  onCreated: (res: { token: McpTokenDto; rawToken: string }) => void;
}) {
  const { client } = useApi();
  const isMemberOnly = activeOrgRole === "member";
  const [name, setName] = useState("");
  const [role, setRole] = useState<McpTokenRole>("write");
  // `null` means "not chosen yet": the defaults below are derived at render
  // time because the role and project list usually arrive after this dialog
  // has mounted. The API rejects an unrestricted ("All projects") token from a
  // member with 403, so members are always project-scoped and start with a
  // selectable project instead of a default that cannot be submitted.
  const [scopeChoice, setScopeChoice] = useState<"all" | "specific" | null>(null);
  const [projectChoice, setProjectChoice] = useState<string[] | null>(null);
  const selectableProjects = projects.filter((p) => p.archivedAt === null);
  const scopeAll = isMemberOnly ? false : (scopeChoice ?? "all") === "all";
  const defaultProjectId = selectableProjects[0]?.id;
  const selectedProjectIds = projectChoice ?? (isMemberOnly && defaultProjectId ? [defaultProjectId] : []);
  const setScopeAll = (all: boolean) => setScopeChoice(all ? "all" : "specific");
  const [expiryChoice, setExpiryChoice] = useState("never");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isMemberOnly && role === "admin") {
      setRole("write");
    }
  }, [isMemberOnly, role]);

  const createMutation = useMutation({
    mutationFn: (input: CreateMcpTokenInputRaw) => client.createMcpToken(input),
    onSuccess: (res) => {
      resetForm();
      onCreated(res);
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  });

  const resetForm = () => {
    setName("");
    setRole("write");
    setScopeChoice(null);
    setProjectChoice(null);
    setExpiryChoice("never");
    setError(null);
    createMutation.reset();
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetForm();
    }
    onOpenChange(nextOpen);
  };

  const toggleProject = (projectId: string) => {
    setProjectChoice(
      selectedProjectIds.includes(projectId)
        ? selectedProjectIds.filter((id) => id !== projectId)
        : [...selectedProjectIds, projectId],
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Token name is required.");
      return;
    }
    if (!scopeAll && selectedProjectIds.length === 0) {
      setError(
        isMemberOnly
          ? selectableProjects.length === 0
            ? "There are no active projects to scope this token to. Ask an organization admin for access to a project."
            : "Select at least one project."
          : "Select at least one project or switch scope to All projects.",
      );
      return;
    }
    const expiresInDays = expiryChoice === "never" ? null : Number(expiryChoice);
    createMutation.mutate({
      name: trimmed,
      role,
      projectIds: scopeAll ? null : selectedProjectIds,
      expiresInDays,
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create MCP API Token</DialogTitle>
          <DialogDescription>
            Issue a scoped Bearer token for an external coding agent or MCP client.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mcp-token-name">Token Name</Label>
            <Input
              id="mcp-token-name"
              placeholder="e.g. Claude Code (laptop)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              autoFocus
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label id="mcp-token-role-label">Role</Label>
            <div role="group" aria-labelledby="mcp-token-role-label" className="grid grid-cols-1 gap-2">
              {MCP_TOKEN_ROLES.map((r) => {
                const info = ROLE_DESCRIPTIONS[r];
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
                        <span className="font-normal text-[10px] text-muted-foreground">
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
            <Label id="mcp-token-scope-label">Project Scope</Label>
            <div role="group" aria-labelledby="mcp-token-scope-label" className="flex gap-2">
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
                {selectableProjects.length === 0
                  ? "Members can only create project-scoped tokens, and this organization has no active projects yet."
                  : "Members can only create project-scoped tokens. All projects requires org admin or owner."}
              </p>
            )}
            {role === "admin" && !scopeAll && (
              <p className="text-[11px] text-amber-700">
                Note: <code className="font-mono">register_project</code> requires an unrestricted{" "}
                <strong>All projects</strong> admin token.
              </p>
            )}
            {!scopeAll && selectableProjects.length > 0 && (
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
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mcp-token-expiry">Expiration</Label>
            <select
              id="mcp-token-expiry"
              value={expiryChoice}
              onChange={(e) => setExpiryChoice(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {error && (
            <p role="alert" className="text-xs text-red-600">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending}>
              {createMutation.isPending ? "Creating..." : "Create Token"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

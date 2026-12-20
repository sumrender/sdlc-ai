import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Plug, Plus } from "lucide-react";
import type { OrgMemberRole, ProjectSummary } from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import type { McpAuthSnippetMode } from "~/components/mcp-settings/AuthModeToggle";
import { ClientSnippetsSection } from "~/components/mcp-settings/ClientSnippetsSection";
import { CreateMcpTokenDialog } from "~/components/mcp-settings/CreateMcpTokenDialog";
import { CreatedTokenBanner, type CreatedMcpToken } from "~/components/mcp-settings/CreatedTokenBanner";
import { EndpointSection } from "~/components/mcp-settings/EndpointSection";
import { McpTokensSection } from "~/components/mcp-settings/McpTokensSection";
import { OAuthGrantsSection } from "~/components/mcp-settings/OAuthGrantsSection";
import { SetupPromptSection } from "~/components/mcp-settings/SetupPromptSection";
import { useMcpUrl } from "~/components/mcp-settings/use-mcp-url";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useAuthMe } from "~/lib/auth-query";
import { useInvalidateMcpTokens } from "~/lib/mcp-query";
import { useProjectsQuery } from "~/lib/settings-query";

export const Route = createFileRoute("/settings/mcp")({
  component: McpAccessPage,
});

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
  const projectsQuery = useProjectsQuery();
  const projects = projectsQuery.data ?? [];
  const invalidateTokens = useInvalidateMcpTokens();
  const mcpUrl = useMcpUrl();

  const [createdToken, setCreatedToken] = useState<CreatedMcpToken | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [authSnippetMode, setAuthSnippetMode] = useState<McpAuthSnippetMode>("oauth");
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  useEffect(() => {
    if (createdToken) {
      setAuthSnippetMode("bearer");
    }
  }, [createdToken]);

  const projectById = new Map<string, ProjectSummary>(projects.map((p) => [p.id, p]));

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

      {createdToken && <CreatedTokenBanner created={createdToken} onDismiss={() => setCreatedToken(null)} />}

      {actionError && <ErrorBanner>{actionError}</ErrorBanner>}

      <SetupPromptSection
        mcpUrl={mcpUrl}
        authMode={authSnippetMode}
        onAuthModeChange={setAuthSnippetMode}
        createdToken={createdToken}
        org={activeOrg ? { name: activeOrg.name, slug: activeOrg.slug } : null}
      />

      <EndpointSection mcpUrl={mcpUrl} />

      <ClientSnippetsSection
        mcpUrl={mcpUrl}
        rawToken={createdToken?.rawToken ?? null}
        authMode={authSnippetMode}
        onAuthModeChange={setAuthSnippetMode}
      />

      <OAuthGrantsSection
        orgId={activeOrg?.id}
        projectById={projectById}
        onConfirm={setConfirm}
        onActionError={setActionError}
      />

      <McpTokensSection
        orgId={activeOrg?.id}
        projectById={projectById}
        onCreate={() => setCreateOpen(true)}
        onConfirm={setConfirm}
        onActionError={setActionError}
      />

      <CreateMcpTokenDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projects={projects}
        activeOrgRole={activeOrg?.role}
        onCreated={(res) => {
          setCreatedToken(res);
          setCreateOpen(false);
          invalidateTokens();
        }}
      />
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} testId="mcp-confirm" />
    </div>
  );
}

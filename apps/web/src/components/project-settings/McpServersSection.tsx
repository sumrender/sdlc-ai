import { useState } from "react";
import { Plug } from "lucide-react";
import { extractSecretRefs, type McpServerConfig, type McpServerTestResult } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useTestProjectMcpServer } from "~/lib/project-settings-query";
import { cn } from "~/lib/utils";

export function collectMcpSecretRefs(server: McpServerConfig): string[] {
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

export function McpServersSection({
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
  const testMcpServer = useTestProjectMcpServer(projectId);
  const testing = testMcpServer.isPending;
  const [testResult, setTestResult] = useState<McpServerTestResult | null>(null);
  const secretRefs = collectMcpSecretRefs(server);
  const missingRefs = secretRefs.filter((name) => !savedSecretNames.has(name));

  async function handleTest() {
    setTestResult(await testMcpServer.mutateAsync(server.id));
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

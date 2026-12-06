import { useState, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Github,
  Pin,
  PinOff,
  Play,
  Plug,
  Terminal,
} from "lucide-react";
import { Badge } from "./ui/Badge";
import { CopyButton } from "./ui/CopyButton";
import {
  buildInboundMcpSnippet,
  DEFAULT_MCP_URL,
  DEFAULT_SIGN_IN_URL,
  DEMO_VIDEO_URL,
  HERO_PIPELINE_STAGES,
  HERO_PREVIEW_LOGS,
  OUTBOUND_MCP_SNIPPET,
  type PreviewLogEntry,
} from "../data/site-content";
import { cn } from "../lib/utils";

type WorkbenchTabId = "pipeline" | "preview" | "mcp";
type McpDirection = "outbound" | "inbound";
type LogServiceFilter = "all" | PreviewLogEntry["service"];

const TABS: ReadonlyArray<{ readonly id: WorkbenchTabId; readonly label: string }> = [
  { id: "pipeline", label: "Factory Pipeline" },
  { id: "preview", label: "Live Preview" },
  { id: "mcp", label: "Agent MCP" },
];

export interface HeroWorkbenchProps {
  signInUrl?: string;
  githubOAuthEnabled?: boolean;
  isAuthenticated?: boolean;
  authenticatedUser?: { githubLogin: string; activeOrgName: string } | null;
  dashboardUrl?: string;
  mcpUrl?: string;
  authError?: string | null;
  devLoginSlot?: ReactNode;
}

export function HeroWorkbench({
  signInUrl = DEFAULT_SIGN_IN_URL,
  githubOAuthEnabled = true,
  isAuthenticated = false,
  authenticatedUser = null,
  dashboardUrl = "/",
  mcpUrl = DEFAULT_MCP_URL,
  authError = null,
  devLoginSlot,
}: HeroWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<WorkbenchTabId>("pipeline");
  const [selectedStageId, setSelectedStageId] = useState<string>(HERO_PIPELINE_STAGES[2]?.id ?? "verify");
  const [ttlMinutes, setTtlMinutes] = useState<number>(28);
  const [isMainPinned, setIsMainPinned] = useState<boolean>(true);
  const [serviceFilter, setServiceFilter] = useState<LogServiceFilter>("all");
  const [mcpDirection, setMcpDirection] = useState<McpDirection>("outbound");

  const activeStage = HERO_PIPELINE_STAGES.find((s) => s.id === selectedStageId) ?? HERO_PIPELINE_STAGES[0];
  const inboundSnippet = buildInboundMcpSnippet(mcpUrl);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const nextIdx = event.key === "ArrowRight" ? (idx + 1) % TABS.length : (idx - 1 + TABS.length) % TABS.length;
    const nextTab = TABS[nextIdx];
    if (nextTab) setActiveTab(nextTab.id);
  };

  const visibleLogs =
    serviceFilter === "all" ? HERO_PREVIEW_LOGS : HERO_PREVIEW_LOGS.filter((line) => line.service === serviceFilter);

  return (
    <section id="top" className="bg-background py-12 sm:py-16">
      <div className="mx-auto grid max-w-6xl items-start gap-8 px-4 sm:px-6 lg:grid-cols-12 lg:gap-10">
        <div className="lg:col-span-5">
          {authError && (
            <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              Could not reach control-plane API: {authError}
            </p>
          )}

          {isAuthenticated && authenticatedUser && (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-950">
              <p>
                Signed in as <span className="font-mono font-semibold">@{authenticatedUser.githubLogin}</span> in{" "}
                <span className="font-semibold">{authenticatedUser.activeOrgName}</span>.
              </p>
              <a
                href={dashboardUrl}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-emerald-700 px-2.5 text-xs font-medium text-white transition-colors hover:bg-emerald-800"
              >
                <span>Dashboard</span>
                <ArrowRight className="h-3 w-3" aria-hidden />
              </a>
            </div>
          )}

          <h1 className="text-balance text-3xl font-semibold tracking-tight text-foreground sm:text-[2.2rem] lg:leading-[1.12]">
            A software factory, ephemeral E2E runner, and preview cloud for coding agents.
          </h1>
          <p className="mt-4 max-w-[65ch] text-[15px] leading-relaxed text-muted-foreground">
            Run isolated pipelines that plan, code, verify full-stack E2E suites from scratch, and launch live branch previews before
            you merge and poll your GitHub Actions deploy. Open core to self-host or try free today via our hosted OAuth 2.1 MCP
            server—with warm cloud sandboxes on the roadmap.
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            {isAuthenticated ? (
              <>
                <a
                  href={dashboardUrl}
                  className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
                >
                  <span>Continue to Dashboard</span>
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </a>
                {githubOAuthEnabled && (
                  <a
                    href={signInUrl}
                    data-testid="github-oauth-login-btn"
                    className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-input bg-card px-3.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
                  >
                    <Github className="h-4 w-4" aria-hidden />
                    <span>Switch account</span>
                  </a>
                )}
              </>
            ) : githubOAuthEnabled ? (
              <a
                href={signInUrl}
                data-testid="github-oauth-login-btn"
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
              >
                <Github className="h-4 w-4" aria-hidden />
                <span>Sign in with GitHub</span>
              </a>
            ) : (
              <button
                type="button"
                disabled
                className="inline-flex h-10 cursor-not-allowed items-center gap-2 rounded-lg bg-primary/50 px-4 text-sm font-medium text-primary-foreground/85"
              >
                <Github className="h-4 w-4" aria-hidden />
                <span>Sign in with GitHub</span>
              </button>
            )}

            <a
              href="#try-mcp"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-input bg-card px-3.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
            >
              <Plug className="h-3.5 w-3.5 text-primary" aria-hidden />
              <span>Try with MCP</span>
            </a>

            <a
              href={DEMO_VIDEO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-input bg-card px-3 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent"
            >
              <Play className="h-3.5 w-3.5 text-primary" aria-hidden />
              <span>Demo</span>
            </a>

            <a
              href="#quickstart"
              className="inline-flex h-10 items-center px-1.5 text-sm font-medium text-[hsl(var(--cf-link))] transition-colors hover:underline"
            >
              Self-host
            </a>
          </div>

          {!githubOAuthEnabled && (
            <p className="mt-2.5 text-[11px] text-muted-foreground">
              GitHub OAuth is not configured on this server (<code className="font-mono">GITHUB_OAUTH_CLIENT_ID</code> /{" "}
              <code className="font-mono">GITHUB_OAUTH_CLIENT_SECRET</code> unset).
            </p>
          )}

          {devLoginSlot && (
            <div id="dev-login" className="mt-6 rounded-lg border border-border bg-card p-4">
              {devLoginSlot}
            </div>
          )}

          <dl className="mt-8 grid grid-cols-1 gap-3 border-t border-border pt-5 text-[13px] sm:grid-cols-3">
            <div>
              <dt className="font-medium text-foreground">Open-core self-host</dt>
              <dd className="mt-0.5 text-muted-foreground">Docker &amp; AWS Terraform</dd>
            </div>
            <div>
              <dt className="font-medium text-foreground">Zero sandbox secrets</dt>
              <dd className="mt-0.5 text-muted-foreground">Scoped Git, LLM &amp; MCP</dd>
            </div>
            <div>
              <dt className="font-medium text-foreground">OAuth 2.1 MCP</dt>
              <dd className="mt-0.5 text-muted-foreground">Claude, Codex, OpenCode</dd>
            </div>
          </dl>
        </div>

        <div className="min-w-0 lg:col-span-7">
          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/40 px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs">
                <span aria-hidden className="h-2 w-2 rounded-full bg-[#f6821f]" />
                <span className="font-semibold text-foreground">acme/billing-service</span>
                <span className="font-mono text-[11px] text-muted-foreground">task/42-billing-sync</span>
              </div>
              <div role="tablist" aria-label="Product capability preview" className="flex items-center gap-1">
                {TABS.map((tab, idx) => {
                  const selected = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      id={`workbench-tab-${tab.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`workbench-panel-${tab.id}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setActiveTab(tab.id)}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "bg-card text-foreground shadow-sm ring-1 ring-border"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {activeTab === "pipeline" && activeStage && (
              <div
                id="workbench-panel-pipeline"
                role="tabpanel"
                aria-labelledby="workbench-tab-pipeline"
                className="divide-y divide-border"
              >
                <div className="grid grid-cols-3 gap-1.5 bg-background/60 p-3 sm:grid-cols-6">
                  {HERO_PIPELINE_STAGES.map((stage) => {
                    const isSelected = stage.id === activeStage.id;
                    return (
                      <button
                        key={stage.id}
                        type="button"
                        onClick={() => setSelectedStageId(stage.id)}
                        className={cn(
                          "flex flex-col items-start rounded-md px-2.5 py-2 text-left transition-colors",
                          isSelected ? "bg-card ring-1 ring-primary" : "bg-card/70 hover:bg-card",
                        )}
                      >
                        <span className="font-mono text-[10px] font-semibold text-foreground">{stage.shortLabel}</span>
                        <span
                          className={cn(
                            "mt-1 text-[11px] font-medium",
                            stage.statusTone === "success" && "text-emerald-700",
                            stage.statusTone === "info" && "text-blue-700",
                            stage.statusTone === "warning" && "text-amber-800",
                          )}
                        >
                          {stage.statusLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-muted-foreground">{activeStage.stageKind}</span>
                      <Badge variant={activeStage.statusTone}>{activeStage.statusLabel}</Badge>
                    </div>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                      <GitBranch className="h-3.5 w-3.5" aria-hidden />
                      PR #42
                    </span>
                  </div>

                  <p className="mt-2.5 text-sm font-semibold text-foreground">{activeStage.summaryTitle}</p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{activeStage.summaryBody}</p>

                  <div className="mt-4 flex flex-wrap gap-1.5">
                    {activeStage.artifacts.map((artifact) => (
                      <span
                        key={artifact}
                        className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-1 font-mono text-[11px] text-foreground"
                      >
                        <CheckCircle2 className="h-3 w-3 text-emerald-700" aria-hidden />
                        {artifact}
                      </span>
                    ))}
                  </div>

                  <dl className="mt-4 grid grid-cols-1 gap-3 border-t border-border pt-3 text-xs sm:grid-cols-3">
                    {activeStage.metadata.map((item) => (
                      <div key={item.label}>
                        <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
                        <dd className="mt-0.5 font-mono text-xs font-medium text-foreground tabular">{item.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              </div>
            )}

            {activeTab === "preview" && (
              <div
                id="workbench-panel-preview"
                role="tabpanel"
                aria-labelledby="workbench-tab-preview"
                className="divide-y divide-border"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="success">Live</Badge>
                    {isMainPinned && (
                      <Badge variant="info">
                        <Pin className="h-3 w-3" aria-hidden />
                        Main Preview
                      </Badge>
                    )}
                    <span className="font-mono font-medium text-foreground">
                      {isMainPinned ? "acme-billing.preview.local" : "p8k3m9x2.preview.local"}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] text-muted-foreground tabular">
                      <Clock className="h-3 w-3" aria-hidden />
                      {ttlMinutes}m left
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setIsMainPinned((v) => !v)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
                    >
                      {isMainPinned ? (
                        <>
                          <PinOff className="h-3.5 w-3.5" aria-hidden />
                          <span>Unpin Main</span>
                        </>
                      ) : (
                        <>
                          <Pin className="h-3.5 w-3.5" aria-hidden />
                          <span>Promote to Main</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTtlMinutes((m) => Math.min(240, m + 30))}
                      className="inline-flex h-7 items-center rounded-md border border-input bg-card px-2.5 font-mono text-xs font-medium text-foreground transition-colors hover:bg-secondary tabular"
                    >
                      +30m
                    </button>
                    <a
                      href="#product"
                      className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                    >
                      <ExternalLink className="h-3 w-3" aria-hidden />
                      <span>Open Preview</span>
                    </a>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/30 px-4 py-2 text-xs">
                  <span className="font-mono text-[11px] text-muted-foreground">
                    branch task/42-billing-sync · port 3000 · signed session cookie
                  </span>
                  <div role="group" aria-label="Filter preview logs by service" className="flex items-center gap-1">
                    {(["all", "web", "api", "postgres"] as const).map((svc) => (
                      <button
                        key={svc}
                        type="button"
                        aria-pressed={serviceFilter === svc}
                        onClick={() => setServiceFilter(svc)}
                        className={cn(
                          "rounded px-2 py-0.5 font-mono text-[11px] font-medium transition-colors",
                          serviceFilter === svc
                            ? "bg-foreground text-background"
                            : "bg-secondary text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {svc}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="max-h-52 overflow-auto bg-secondary/40 px-4 py-3 font-mono text-[12px] leading-5">
                  {visibleLogs.map((entry, idx) => (
                    <div key={`${entry.at}-${entry.service}-${idx}`} className="flex gap-2.5 whitespace-pre-wrap break-words">
                      <span className="shrink-0 text-muted-foreground tabular">{entry.at}</span>
                      <span className="shrink-0 font-medium text-blue-700">[{entry.service}]</span>
                      <span className="min-w-0 flex-1 text-foreground">{entry.line}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {activeTab === "mcp" && (
              <div
                id="workbench-panel-mcp"
                role="tabpanel"
                aria-labelledby="workbench-tab-mcp"
                className="divide-y divide-border"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="inline-flex rounded-md bg-secondary p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setMcpDirection("outbound")}
                      className={cn(
                        "rounded px-2.5 py-1 font-medium transition-colors",
                        mcpDirection === "outbound" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Outbound MCP (Shipped)
                    </button>
                    <button
                      type="button"
                      onClick={() => setMcpDirection("inbound")}
                      className={cn(
                        "rounded px-2.5 py-1 font-medium transition-colors",
                        mcpDirection === "inbound" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Inbound MCP (Shipped)
                    </button>
                  </div>

                  <CopyButton
                    value={mcpDirection === "outbound" ? OUTBOUND_MCP_SNIPPET : inboundSnippet}
                    label="Copy JSON"
                  />
                </div>

                {mcpDirection === "outbound" ? (
                  <div className="p-4">
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <Plug className="h-3.5 w-3.5 text-primary" aria-hidden />
                        SDLC-AI connects to your MCP servers (remote proxy + local stdio)
                      </span>
                      <Badge variant="success">12 tools · 84ms test</Badge>
                    </div>
                    <pre className="overflow-x-auto rounded-md bg-secondary/50 p-3 font-mono text-[11.5px] leading-5 text-foreground">
                      <code>{OUTBOUND_MCP_SNIPPET}</code>
                    </pre>
                  </div>
                ) : (
                  <div className="p-4">
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden />
                        External agents call SDLC-AI to ship PRs, run E2E, &amp; launch previews
                      </span>
                      <Badge variant="success">Shipped · OAuth 2.1</Badge>
                    </div>
                    <pre className="overflow-x-auto rounded-md bg-secondary/50 p-3 font-mono text-[11.5px] leading-5 text-foreground">
                      <code>{inboundSnippet}</code>
                    </pre>
                    <div className="mt-2.5 rounded-md bg-secondary/35 px-3 py-2 font-mono text-[11.5px] text-foreground">
                      <span className="text-muted-foreground">&gt; call </span>
                      <span>start_preview(taskId=&quot;task_42&quot;, promoteMain=true)</span>
                      <span className="text-emerald-700"> -&gt; https://acme-billing.preview.sdlc-ai.dev</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-border bg-secondary/30 px-4 py-2 text-[11px] text-muted-foreground">
              <span>Interactive product preview · illustrative run data</span>
              <span className="font-mono">SSE · PostgreSQL LISTEN/NOTIFY</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

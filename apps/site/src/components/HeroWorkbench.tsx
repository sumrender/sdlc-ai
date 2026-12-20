import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Github, Pin, PinOff, Play } from "lucide-react";
import { sanitizeReturnTo } from "@sdlc-ai/shared";
import {
  DEFAULT_SIGN_IN_URL,
  DEMO_VIDEO_URL,
  HERO_PIPELINE_STAGES,
  HERO_PREVIEW_LOGS,
  type PreviewLogEntry,
} from "../data/site-content";
import { nextTabIndex } from "../lib/tabs";
import { cn } from "../lib/utils";
import { Badge } from "./ui/Badge";

type WorkbenchTabId = "pipeline" | "e2e" | "preview";
type LogServiceFilter = "all" | PreviewLogEntry["service"];

const TABS: ReadonlyArray<{ readonly id: WorkbenchTabId; readonly label: string }> = [
  { id: "pipeline", label: "Factory Pipeline" },
  { id: "e2e", label: "Ephemeral E2E" },
  { id: "preview", label: "Live Preview" },
];

const OAUTH_DISABLED_REASON =
  "GitHub sign-in is not configured on this server yet. Ask the administrator to set the GitHub OAuth credentials.";

export interface HeroWorkbenchProps {
  signInUrl?: string;
  githubOAuthEnabled?: boolean;
  isAuthenticated?: boolean;
  authenticatedUser?: { githubLogin: string; activeOrgName: string } | null;
  dashboardUrl?: string;
  authError?: string | null;
  devLoginSlot?: ReactNode;
}

export function HeroWorkbench({
  signInUrl = DEFAULT_SIGN_IN_URL,
  githubOAuthEnabled = true,
  isAuthenticated = false,
  authenticatedUser = null,
  dashboardUrl: rawDashboardUrl = "/",
  authError = null,
  devLoginSlot,
}: HeroWorkbenchProps) {
  const dashboardUrl = sanitizeReturnTo(rawDashboardUrl);
  const [activeTab, setActiveTab] = useState<WorkbenchTabId>("pipeline");
  const [selectedStageId, setSelectedStageId] = useState<string>(HERO_PIPELINE_STAGES[5]?.id ?? "human");
  const [ttlMinutes, setTtlMinutes] = useState<number>(28);
  const [isMainPinned, setIsMainPinned] = useState<boolean>(true);
  const [serviceFilter, setServiceFilter] = useState<LogServiceFilter>("all");
  const tabRefs = useRef(new Map<WorkbenchTabId, HTMLButtonElement>());

  const activeStage = HERO_PIPELINE_STAGES.find((s) => s.id === selectedStageId) ?? HERO_PIPELINE_STAGES[0];
  const visibleLogs =
    serviceFilter === "all" ? HERO_PREVIEW_LOGS : HERO_PREVIEW_LOGS.filter((line) => line.service === serviceFilter);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const nextIdx = nextTabIndex(event.key, idx, TABS.length);
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = TABS[nextIdx];
    if (!nextTab) return;
    setActiveTab(nextTab.id);
    // Roving tabindex: focus has to follow the selection, otherwise it stays on
    // a tab that just became tabIndex=-1 and the next arrow key goes nowhere.
    tabRefs.current.get(nextTab.id)?.focus();
  };

  return (
    <section id="top" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail px-4 pb-16 pt-10 sm:px-10 sm:pt-14">
        {authError && (
          <p
            role="alert"
            className="mx-auto mb-6 max-w-2xl rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700"
          >
            Could not reach control-plane API: {authError}
          </p>
        )}

        {isAuthenticated && authenticatedUser && (
          <div className="mx-auto mb-6 flex max-w-2xl flex-wrap items-center justify-between gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-2.5 text-xs text-emerald-950">
            <p>
              Signed in as <span className="font-mono font-semibold">@{authenticatedUser.githubLogin}</span> in{" "}
              <span className="font-semibold">{authenticatedUser.activeOrgName}</span>.
            </p>
            <a
              href={dashboardUrl}
              className="inline-flex h-7 items-center gap-1 rounded-full bg-emerald-700 px-3 text-xs font-medium text-white transition-colors hover:bg-emerald-800"
            >
              <span>Continue to Dashboard</span>
              <ArrowRight className="h-3 w-3" aria-hidden />
            </a>
          </div>
        )}

        <div className="flex justify-center">
          <a
            href="#try-mcp"
            className="inline-flex max-w-full items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-1.5 text-center text-xs font-medium text-muted-foreground shadow-sm transition-colors hover:border-brand/40 hover:text-foreground sm:rounded-full sm:py-1"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
            <span>Hosted OAuth 2.1 MCP server live — try free with Claude, Codex, Grok Build &amp; OpenCode</span>
            <ArrowRight className="h-3 w-3 shrink-0 text-brand" aria-hidden />
          </a>
        </div>

        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-4xl font-medium tracking-[-0.036em] leading-[1.08] text-foreground sm:text-5xl lg:text-[3.5rem]">
            Software pipelines, ephemeral E2E, and branch previews for coding agents.
          </h1>
          <p className="mx-auto mt-4 max-w-[62ch] text-[15px] leading-relaxed text-muted-foreground sm:text-base">
            Hand off tasks from planning to reviewed PRs, spin up multi-service Playwright suites on demand, and inspect
            live previews inside zero-secret sandboxes—from your browser or MCP.
          </p>

          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            {isAuthenticated ? (
              <>
                <a
                  href={dashboardUrl}
                  className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
                >
                  <span>Continue to Dashboard</span>
                  <ArrowRight className="h-4 w-4 shrink-0" aria-hidden />
                </a>
                {githubOAuthEnabled && (
                  <a
                    href={signInUrl}
                    data-testid="github-oauth-login-btn"
                    className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-border bg-card px-4 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-secondary"
                  >
                    <Github className="h-4 w-4 shrink-0" aria-hidden />
                    <span>Switch account</span>
                  </a>
                )}
              </>
            ) : githubOAuthEnabled ? (
              <a
                href={signInUrl}
                data-testid="github-oauth-login-btn"
                className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
              >
                <Github className="h-4 w-4 shrink-0" aria-hidden />
                <span>Sign in with GitHub</span>
              </a>
            ) : (
              <button
                type="button"
                disabled
                title={OAUTH_DISABLED_REASON}
                aria-describedby="github-oauth-disabled-note"
                data-testid="github-oauth-login-disabled-btn"
                className="inline-flex h-10 cursor-not-allowed items-center gap-2 whitespace-nowrap rounded-full bg-primary/50 px-5 text-sm font-medium text-primary-foreground/85"
              >
                <Github className="h-4 w-4 shrink-0" aria-hidden />
                <span>Sign in with GitHub</span>
              </button>
            )}

            <a
              href="#try-mcp"
              className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-brand bg-card px-5 text-sm font-medium text-brand shadow-sm transition-colors hover:bg-brand-soft"
            >
              <span>Connect via MCP</span>
              <span className="flex shrink-0 -space-x-1" aria-hidden>
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand-soft font-mono text-[9px] font-semibold text-brand ring-1 ring-card">
                  C
                </span>
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-secondary font-mono text-[9px] font-semibold text-foreground ring-1 ring-card">
                  X
                </span>
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-secondary font-mono text-[9px] font-semibold text-foreground ring-1 ring-card">
                  G
                </span>
              </span>
            </a>

            <a
              href={DEMO_VIDEO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <Play className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden />
              <span>Demo</span>
            </a>
          </div>

          {!isAuthenticated && !githubOAuthEnabled && (
            <p id="github-oauth-disabled-note" className="mx-auto mt-3 max-w-lg text-xs text-muted-foreground">
              {OAUTH_DISABLED_REASON}
            </p>
          )}

          {devLoginSlot && (
            <div className="mx-auto mt-6 max-w-lg rounded-2xl border border-border bg-card p-4 text-left shadow-sm">
              {devLoginSlot}
            </div>
          )}
        </div>

        {/* Framed Interactive Workbench (3 product tabs — zero duplicate MCP snippets) */}
        <div className="bp-console-frame mx-auto mt-10 max-w-5xl">
          <div className="overflow-hidden rounded-[13px] border border-border bg-card shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-secondary/55 px-4 py-2.5">
              <div className="flex items-center gap-2.5">
                <div className="flex items-center gap-1.5" aria-hidden>
                  <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
                  <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
                  <span className="h-2.5 w-2.5 rounded-full bg-stone-300" />
                </div>
                <span className="font-mono text-xs font-medium text-muted-foreground">
                  acme/checkout-platform · task #142
                </span>
              </div>

              <div role="tablist" aria-label="Product workbench tabs" className="flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-secondary p-0.5">
                {TABS.map((tab, idx) => {
                  const selected = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      id={`wb-tab-${tab.id}`}
                      ref={(node) => {
                        if (node) tabRefs.current.set(tab.id, node);
                        else tabRefs.current.delete(tab.id);
                      }}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`wb-panel-${tab.id}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setActiveTab(tab.id)}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      className={cn(
                        "shrink-0 whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium transition-colors",
                        selected ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {activeTab === "pipeline" && activeStage && (
              <div id="wb-panel-pipeline" role="tabpanel" aria-labelledby="wb-tab-pipeline" className="p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-4">
                  <div>
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      Add Stripe webhook idempotency &amp; checkout retries
                    </h2>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                      {activeStage.summaryTitle}
                    </p>
                  </div>
                  <Badge
                    variant={activeStage.stageKind === "HUMAN_REVIEW" ? "warning" : "success"}
                    className="font-mono text-[11px]"
                  >
                    {activeStage.stageKind} &middot; {activeStage.badgeText}
                  </Badge>
                </div>

                {/* Stepped Execution Trace */}
                <div className="mt-4 grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
                  {HERO_PIPELINE_STAGES.map((stage) => {
                    const isSelected = stage.id === activeStage.id;
                    return (
                      <button
                        key={stage.id}
                        type="button"
                        onClick={() => setSelectedStageId(stage.id)}
                        aria-pressed={isSelected}
                        className={cn(
                          "rounded-xl border p-2.5 text-left transition-colors",
                          isSelected
                            ? "border-brand bg-brand-soft/65 text-foreground"
                            : "border-border bg-secondary/40 text-muted-foreground hover:bg-secondary/75 hover:text-foreground",
                        )}
                      >
                        <div className="flex items-center justify-between gap-1 font-mono text-[11px] tabular">
                          <span>{stage.timestamp}</span>
                          <span className={cn("font-semibold", isSelected ? "text-brand" : "text-emerald-700")}>
                            {stage.badgeText}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-xs font-semibold text-foreground">{stage.shortLabel}</div>
                      </button>
                    );
                  })}
                </div>

                {/* Hardware Console Readout */}
                <div className="mt-4 overflow-hidden rounded-xl border border-white/10 bg-console p-4 text-stone-200">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5 font-mono text-[11px]">
                    <span className="min-w-0 break-words text-orange-400">{activeStage.logHeaderLeft}</span>
                    <span className="min-w-0 break-words tabular text-emerald-400">{activeStage.logHeaderRight}</span>
                  </div>
                  <div className="mt-3 space-y-1.5 font-mono text-xs leading-relaxed text-stone-300">
                    {activeStage.logLines.map((line) => (
                      <div key={line} className="break-words">{line}</div>
                    ))}
                  </div>
                  <div className="mt-4 grid gap-2 border-t border-white/10 pt-3 sm:grid-cols-3">
                    {activeStage.metrics.map((m) => (
                      <div key={m.label} className="flex items-center justify-between rounded-lg bg-white/5 px-3 py-1.5 font-mono text-[11px]">
                        <span className="text-stone-400">{m.label}</span>
                        <span className="font-medium text-stone-100">{m.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {activeTab === "e2e" && (
              <div id="wb-panel-e2e" role="tabpanel" aria-labelledby="wb-tab-e2e" className="p-5 sm:p-6">
                <div className="grid gap-4 lg:grid-cols-3">
                  <div className="rounded-xl border border-border bg-secondary/40 p-4 lg:col-span-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        Standalone E2E Stack · pr/189
                      </span>
                      <Badge variant="success" className="font-mono">
                        COMPLETED in 74s
                      </Badge>
                    </div>
                    <div className="mt-3 space-y-1.5 font-mono text-xs text-muted-foreground">
                      <div>
                        &rsaquo; Sidecars healthy: <span className="font-medium text-foreground">postgres:16</span>,{" "}
                        <span className="font-medium text-foreground">redis:7</span>
                      </div>
                      <div>
                        &rsaquo; Managed processes: <span className="font-medium text-foreground">api (:3998)</span>,{" "}
                        <span className="font-medium text-foreground">web (:3999)</span>
                      </div>
                      <div>
                        &rsaquo; Suite <span className="font-medium text-foreground">pnpm test:e2e --grep @checkout</span>{" "}
                        &rarr; 48 passed, 0 failed
                      </div>
                      <div>&rsaquo; Artifacts persisted to S3: HTML report, 2 Playwright traces, 1 video</div>
                    </div>
                  </div>

                  <div className="flex flex-col justify-between rounded-xl border border-white/10 bg-console p-4 text-xs text-stone-200">
                    <div>
                      <p className="font-mono text-[11px] uppercase tracking-wider text-stone-400">Capture Policy</p>
                      <div className="mt-2.5 space-y-1 font-mono text-xs">
                        <div>
                          video: <span className="text-orange-400">&quot;retain-on-failure&quot;</span>
                        </div>
                        <div>
                          trace: <span className="text-orange-400">&quot;on&quot;</span>
                        </div>
                        <div>
                          htmlReport: <span className="text-emerald-400">true</span>
                        </div>
                      </div>
                    </div>
                    <div className="mt-4 rounded-lg border border-white/10 bg-white/5 px-3 py-2 font-mono text-[11px] text-stone-300">
                      Guaranteed clean teardown on pass, failure, or cancel.
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "preview" && (
              <div id="wb-panel-preview" role="tabpanel" aria-labelledby="wb-tab-preview" className="p-5 sm:p-6">
                <div className="grid gap-4 lg:grid-cols-3">
                  <div className="flex flex-col justify-between rounded-xl border border-border bg-secondary/40 p-4">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-medium text-muted-foreground">TASK PREVIEW</span>
                        <Badge variant="success" className="font-mono text-[10px]">
                          RUNNING
                        </Badge>
                      </div>
                      <p className="mt-2 truncate font-mono text-xs font-semibold text-brand">
                        https://p-142.preview.sdlc.sumrender.in
                      </p>
                      <p className="mt-1 font-mono text-[11px] tabular text-muted-foreground">
                        TTL remaining: {ttlMinutes}m
                      </p>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setTtlMinutes((m) => Math.min(240, m + 30))}
                        className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
                      >
                        +30m TTL
                      </button>
                      <button
                        type="button"
                        aria-pressed={isMainPinned}
                        onClick={() => setIsMainPinned((v) => !v)}
                        className={cn(
                          "inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors",
                          isMainPinned
                            ? "border-brand/40 bg-brand-soft text-brand"
                            : "border-border bg-card text-foreground hover:bg-secondary",
                        )}
                      >
                        {isMainPinned ? (
                          <>
                            <Pin className="h-3 w-3" aria-hidden />
                            <span>Main Pinned</span>
                          </>
                        ) : (
                          <>
                            <PinOff className="h-3 w-3" aria-hidden />
                            <span>Pin Main URL</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="rounded-xl border border-white/10 bg-console p-4 font-mono text-xs text-stone-200 lg:col-span-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5">
                      <span className="text-[11px] text-stone-400">SERVICE LOGS · SECRET-REDACTED</span>
                      <div className="flex flex-wrap items-center gap-1">
                        {(["all", "web", "api", "postgres"] as const).map((svc) => (
                          <button
                            key={svc}
                            type="button"
                            aria-pressed={serviceFilter === svc}
                            onClick={() => setServiceFilter(svc)}
                            className={cn(
                              "rounded px-2 py-0.5 text-[11px] transition-colors",
                              serviceFilter === svc
                                ? "bg-brand text-white"
                                : "bg-white/10 text-stone-300 hover:bg-white/20",
                            )}
                          >
                            {svc}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="mt-3 space-y-1.5 text-[11.5px] leading-relaxed">
                      {visibleLogs.map((entry) => (
                        <div key={`${entry.at}-${entry.service}`} className="flex gap-2">
                          <span className="shrink-0 text-stone-500">{entry.at}</span>
                          <span className="shrink-0 text-orange-400">[{entry.service}]</span>
                          <span className="min-w-0 break-words text-stone-200">{entry.line}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

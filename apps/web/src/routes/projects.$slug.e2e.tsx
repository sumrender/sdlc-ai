import { useCallback, useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import type { RunStatus, VerifyCaptureMode } from "@sdlc-ai/shared";
import { ExternalLink, FileVideo, Loader2, Play, RefreshCw, Terminal } from "lucide-react";
import { ProjectNavTabs } from "~/components/ProjectNavTabs";
import { Section } from "~/components/Section";
import { Badge, type BadgeProps } from "~/components/ui/badge";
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
import { Textarea } from "~/components/ui/textarea";
import {
  E2E_RUNS_LIST_LIMIT,
  formatCaptureSummary,
  useProjectE2eRuns,
  useStartE2eRunMutation,
} from "~/lib/e2e-query";
import { useProjectSettings } from "~/lib/settings-query";
import { formatDateTime, formatDuration, safeAppUrl } from "~/lib/task-detail";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

const SELECT_CLASS =
  "h-9 w-full rounded-lg border border-input bg-card px-3 py-1 text-sm shadow-sm transition-colors focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50";

function parseStrictPrNumber(raw: string): { value: number | undefined; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined, error: null };
  if (!/^\d+$/.test(trimmed)) {
    return { value: undefined, error: "Pull request number must be a positive integer (digits only)." };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { value: undefined, error: "Pull request number must be a positive integer." };
  }
  return { value: num, error: null };
}

const RUN_BADGE_VARIANT: Record<RunStatus, NonNullable<BadgeProps["variant"]>> = {
  QUEUED: "secondary",
  RUNNING: "info",
  PAUSED: "warning",
  COMPLETED: "success",
  FAILED: "destructive",
  TIMED_OUT: "destructive",
  CANCELLED: "secondary",
};

export const Route = createFileRoute("/projects/$slug/e2e")({
  validateSearch: (search: Record<string, unknown>): { launch?: boolean } => ({
    launch: search.launch === true || search.launch === "1" || search.launch === "true" ? true : undefined,
  }),
  component: ProjectE2ePage,
});

function ProjectE2ePage() {
  const { slug } = Route.useParams();
  const { launch } = Route.useSearch();
  const navigate = useNavigate();
  const settings = useProjectSettings(slug);
  const projectId = settings.data?.project.id ?? "";
  const runsQuery = useProjectE2eRuns(projectId);
  const startMutation = useStartE2eRunMutation(projectId, slug);

  const verifiableComponents = useMemo(
    () => (settings.data?.project.config.components ?? []).filter((c) => Boolean(c.verify)),
    [settings.data],
  );

  const [dialogOpen, setDialogOpen] = useState(false);
  const [ref, setRef] = useState("");
  const [selectedComponents, setSelectedComponents] = useState<string[]>([]);
  const [grep, setGrep] = useState("");
  const [specPathsRaw, setSpecPathsRaw] = useState("");
  const [videoMode, setVideoMode] = useState<VerifyCaptureMode>("retain-on-failure");
  const [traceMode, setTraceMode] = useState<VerifyCaptureMode>("retain-on-failure");
  const [htmlReport, setHtmlReport] = useState(true);
  const [prNumberRaw, setPrNumberRaw] = useState("");
  const [postPrComment, setPostPrComment] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
    }
  }, [slug]);

  const defaultBranch = settings.data?.project.defaultBranch;
  const archivedAt = settings.data?.project.archivedAt ?? null;

  const openRunDialog = useCallback(
    (branch: string) => {
      setRef(branch);
      setSelectedComponents([]);
      setGrep("");
      setSpecPathsRaw("");
      setVideoMode("retain-on-failure");
      setTraceMode("retain-on-failure");
      setHtmlReport(true);
      setPrNumberRaw("");
      setPostPrComment(false);
      setFormError(null);
      setDialogOpen(true);
    },
    [],
  );

  useEffect(() => {
    if (!launch || !defaultBranch) return;
    if (verifiableComponents.length > 0 && archivedAt === null) {
      openRunDialog(defaultBranch);
    }
    void navigate({ to: "/projects/$slug/e2e", params: { slug }, search: {}, replace: true });
  }, [launch, defaultBranch, verifiableComponents.length, archivedAt, openRunDialog, navigate, slug]);

  const project = settings.data?.project ?? null;
  const prValidation = parseStrictPrNumber(prNumberRaw);

  const toggleComponent = (id: string) => {
    setSelectedComponents((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const specPaths = specPathsRaw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prCheck = parseStrictPrNumber(prNumberRaw);
    if (prCheck.error) {
      setFormError(prCheck.error);
      return;
    }
    const parsedPr = prCheck.value;

    try {
      const created = await startMutation.mutateAsync({
        ...(ref.trim() ? { ref: ref.trim() } : {}),
        ...(selectedComponents.length > 0 ? { componentIds: selectedComponents } : {}),
        ...(grep.trim() ? { grep: grep.trim() } : {}),
        ...(specPaths.length > 0 ? { specPaths } : {}),
        ...(parsedPr ? { pullRequestNumber: parsedPr } : {}),
        postPrComment: Boolean(parsedPr && postPrComment),
        capture: {
          video: videoMode,
          trace: traceMode,
          htmlReport,
        },
      });
      setDialogOpen(false);
      void navigate({ to: "/e2e-runs/$id", params: { id: created.id } });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRefresh = () => {
    if (settings.isError) {
      void settings.refetch();
      return;
    }
    void runsQuery.refetch();
  };

  const isRefreshing = settings.isFetching || runsQuery.isFetching;

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Link to="/projects/$slug" params={{ slug }} className="hover:text-foreground hover:underline">
              {project?.name ?? slug}
            </Link>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">E2E Runs</span>
          </nav>
          <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">E2E Runs</h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {project
              ? `Spin up ${project.owner}/${project.repo} with configured sidecars and run manifest E2E suites without creating a coding task.`
              : "Spin up an isolated environment with configured sidecars and run manifest E2E suites without creating a coding task."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={isRefreshing || (!project && !settings.isError)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} aria-hidden />
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() => {
              if (project) openRunDialog(project.defaultBranch);
            }}
            disabled={!project || verifiableComponents.length === 0 || project.archivedAt !== null}
          >
            <Play className="h-3.5 w-3.5" aria-hidden /> Run Ephemeral E2E
          </Button>
        </div>
      </header>
      <ProjectNavTabs slug={slug} active="e2e" />

      {settings.isPending ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading {slug}…
        </div>
      ) : settings.isError || !project ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          <span>Could not load project "{slug}": {settings.error?.message ?? "Not found"}</span>
          <Button variant="outline" size="sm" onClick={() => void settings.refetch()} disabled={settings.isFetching}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {project.archivedAt !== null && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              This project is archived, so starting new E2E runs is disabled. Restore the project in{" "}
              <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
                Project Settings
              </Link>{" "}
              to run ephemeral E2E suites again.
            </div>
          )}

          {verifiableComponents.length === 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              No components in this project define a <code className="font-mono">verify</code> block yet. Configure{" "}
              <Link to="/projects/$slug/settings" params={{ slug }} className="font-medium underline">
                Project Settings
              </Link>{" "}
              to enable standalone E2E runs.
            </div>
          )}

          <Section
            title="Recent E2E Runs"
            aside={
              <span className="text-xs text-muted-foreground">
                {runsQuery.data
                  ? runsQuery.data.length >= E2E_RUNS_LIST_LIMIT
                    ? `Showing latest ${E2E_RUNS_LIST_LIMIT}`
                    : `${runsQuery.data.length} run${runsQuery.data.length === 1 ? "" : "s"}`
                  : ""}
              </span>
            }
          >
            {runsQuery.isPending ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading E2E runs…
              </div>
            ) : runsQuery.isError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
              >
                <span>Could not load E2E runs: {runsQuery.error.message}</span>
                <Button variant="outline" size="sm" onClick={() => void runsQuery.refetch()} disabled={runsQuery.isFetching}>
                  Retry
                </Button>
              </div>
            ) : runsQuery.data.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                <Terminal className="h-8 w-8 text-muted-foreground/60" />
                <p className="text-sm font-medium">No standalone E2E runs yet</p>
                <p className="max-w-md text-xs text-muted-foreground">
                  Trigger an on-demand run above, via <code className="font-mono">POST /api/projects/{slug}/e2e-runs</code>, GitHub Actions, or the{" "}
                  <code className="font-mono">run_ephemeral_e2e</code> MCP tool.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-border text-xs text-muted-foreground">
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Ref / SHA</th>
                      <th className="py-2 pr-3 font-medium">Components</th>
                      <th className="py-2 pr-3 font-medium">Counts</th>
                      <th className="py-2 pr-3 font-medium">Capture</th>
                      <th className="py-2 pr-3 font-medium">Trigger</th>
                      <th className="py-2 pr-3 font-medium">Duration</th>
                      <th className="py-2 font-medium text-right">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runsQuery.data.map((run) => {
                      const safeReportUrl = safeAppUrl(run.reportUrl);
                      return (
                        <tr key={run.id} className="border-b border-border/60 last:border-0 hover:bg-secondary/30">
                          <td className="py-2.5 pr-3">
                            <Link to="/e2e-runs/$id" params={{ id: run.id }} className="inline-flex items-center gap-1.5">
                              <Badge variant={RUN_BADGE_VARIANT[run.status]}>{run.status}</Badge>
                            </Link>
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-xs">
                            <Link to="/e2e-runs/$id" params={{ id: run.id }} className="hover:underline">
                              {run.ref}
                            </Link>
                            {run.commitSha ? (
                              <span className="ml-1.5 text-muted-foreground">{run.commitSha.slice(0, 7)}</span>
                            ) : null}
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-xs">{run.componentIds.join(", ")}</td>
                          <td className="py-2.5 pr-3 text-xs">
                            {run.passed != null || run.failed != null ? (
                              <span>
                                <span className="text-emerald-700">{run.passed ?? 0} passed</span>
                                {" · "}
                                <span className={run.failed ? "font-semibold text-red-700" : "text-muted-foreground"}>
                                  {run.failed ?? 0} failed
                                </span>
                              </span>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                            <span className="inline-flex items-center gap-1">
                              <FileVideo className="h-3.5 w-3.5 shrink-0" aria-hidden />
                              {formatCaptureSummary(run.capture)}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">{run.triggerSource}</td>
                          <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                            {formatDuration(run.durationMs)}
                          </td>
                          <td className="py-2.5 text-right text-xs text-muted-foreground">
                            <div className="flex items-center justify-end gap-2">
                              <span>{formatDateTime(run.createdAt)}</span>
                              {safeReportUrl && (
                                <a
                                  href={safeReportUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-0.5 text-primary hover:underline"
                                  title="Open HTML Report"
                                >
                                  Report <ExternalLink className="h-3 w-3" />
                                </a>
                              )}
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

          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle>Run Ephemeral E2E Environment</DialogTitle>
                <DialogDescription>
                  Boots an isolated container + sidecars from your project manifest, executes the selected verify suite(s), captures artifacts, and tears down cleanly.
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={(e) => void handleStart(e)} className="flex flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="e2e-ref">Git Branch, Tag, or Commit Ref</Label>
                  <Input
                    id="e2e-ref"
                    value={ref}
                    onChange={(e) => setRef(e.target.value)}
                    placeholder={project.defaultBranch}
                  />
                </div>

                {verifiableComponents.length > 1 && (
                  <div className="flex flex-col gap-1.5">
                    <Label id="e2e-components-label">
                      Components (leave empty to run all sequentially in one stack)
                    </Label>
                    <div
                      role="group"
                      aria-labelledby="e2e-components-label"
                      className="flex flex-wrap gap-2"
                    >
                      {verifiableComponents.map((c) => {
                        const active = selectedComponents.includes(c.id);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => toggleComponent(c.id)}
                            className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                              active
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border bg-secondary/40 text-foreground hover:bg-secondary"
                            }`}
                          >
                            {c.id}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="e2e-video">Video Capture</Label>
                    <select
                      id="e2e-video"
                      value={videoMode}
                      onChange={(e) => setVideoMode(e.target.value as VerifyCaptureMode)}
                      className={SELECT_CLASS}
                    >
                      <option value="retain-on-failure">On failure only</option>
                      <option value="on">Always (every test)</option>
                      <option value="off">Off</option>
                    </select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="e2e-trace">Trace Capture</Label>
                    <select
                      id="e2e-trace"
                      value={traceMode}
                      onChange={(e) => setTraceMode(e.target.value as VerifyCaptureMode)}
                      className={SELECT_CLASS}
                    >
                      <option value="retain-on-failure">On failure only</option>
                      <option value="on">Always (every test)</option>
                      <option value="off">Off</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={htmlReport}
                    onChange={(e) => setHtmlReport(e.target.checked)}
                    className="h-4 w-4 rounded border-input"
                  />
                  Generate Playwright HTML Report
                </label>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="e2e-grep">Playwright --grep (optional)</Label>
                    <Input
                      id="e2e-grep"
                      value={grep}
                      onChange={(e) => setGrep(e.target.value)}
                      placeholder="@smoke"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="e2e-pr">PR Number (optional)</Label>
                    <Input
                      id="e2e-pr"
                      inputMode="numeric"
                      value={prNumberRaw}
                      onChange={(e) => setPrNumberRaw(e.target.value)}
                      placeholder="123"
                      aria-invalid={Boolean(prValidation.error)}
                      aria-describedby={prValidation.error ? "e2e-pr-error" : undefined}
                    />
                    {prValidation.error && (
                      <p id="e2e-pr-error" role="alert" className="text-xs text-red-700">
                        {prValidation.error}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="e2e-specs">Spec Paths (optional, comma or newline separated)</Label>
                  <Textarea
                    id="e2e-specs"
                    rows={2}
                    value={specPathsRaw}
                    onChange={(e) => setSpecPathsRaw(e.target.value)}
                    placeholder={"e2e/auth.spec.ts\ne2e/checkout.spec.ts"}
                    className="min-h-0 rounded-lg bg-card focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-ring/30"
                  />
                </div>

                {prValidation.value != null && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={postPrComment}
                      onChange={(e) => setPostPrComment(e.target.checked)}
                      className="h-4 w-4 rounded border-input"
                    />
                    Post E2E summary & report links as a PR comment
                  </label>
                )}

                {formError && formError !== prValidation.error && (
                  <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                    {formError}
                  </p>
                )}

                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={startMutation.isPending || Boolean(prValidation.error)}>
                    {startMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                    Launch E2E Run
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </>
      )}
    </div>
  );
}

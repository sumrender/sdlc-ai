import { useCallback, useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import type { RunStatus, VerifyCaptureMode } from "@sdlc-ai/shared";
import { ExternalLink, FileVideo, Loader2, Play, Terminal } from "lucide-react";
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
import { useProjectE2eRuns, useStartE2eRunMutation } from "~/lib/e2e-query";
import { useProjectSettings } from "~/lib/settings-query";
import { formatDateTime, formatDuration } from "~/lib/task-detail";
import { LAST_PROJECT_STORAGE_KEY } from "./index";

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

  if (settings.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading {slug}…</p>;
  }
  if (settings.isError) {
    return (
      <div className="p-6">
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Could not load project "{slug}": {settings.error.message}
        </p>
      </div>
    );
  }

  const { project } = settings.data;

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
    const parsedPr = prNumberRaw.trim() ? Number.parseInt(prNumberRaw.trim(), 10) : undefined;
    if (prNumberRaw.trim() && (!parsedPr || parsedPr <= 0)) {
      setFormError("Pull request number must be a positive integer.");
      return;
    }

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

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Link to="/projects/$slug" params={{ slug }} className="hover:text-foreground hover:underline">
              {project.name}
            </Link>
            <span aria-hidden>/</span>
            <span className="font-medium text-foreground">E2E Runs</span>
          </nav>
          <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">E2E Runs</h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Spin up {project.owner}/{project.repo} with configured sidecars and run manifest E2E suites without creating a coding task.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => openRunDialog(project.defaultBranch)}
          disabled={verifiableComponents.length === 0 || project.archivedAt !== null}
        >
          <Play className="h-3.5 w-3.5" aria-hidden /> Run Ephemeral E2E
        </Button>
      </header>
      <ProjectNavTabs slug={slug} active="e2e" />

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
            {runsQuery.data ? `${runsQuery.data.length} run(s)` : ""}
          </span>
        }
      >
        {runsQuery.isPending ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading E2E runs…
          </div>
        ) : runsQuery.isError ? (
          <p className="text-sm text-red-600">{runsQuery.error.message}</p>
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
                {runsQuery.data.map((run) => (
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
                        <FileVideo className="h-3.5 w-3.5" />
                        v:{run.capture.video} · t:{run.capture.trace}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">{run.triggerSource}</td>
                    <td className="py-2.5 pr-3 text-xs text-muted-foreground">
                      {formatDuration(run.durationMs)}
                    </td>
                    <td className="py-2.5 text-right text-xs text-muted-foreground">
                      <div className="flex items-center justify-end gap-2">
                        <span>{formatDateTime(run.createdAt)}</span>
                        {run.reportUrl && (
                          <a
                            href={run.reportUrl}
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
                ))}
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
                <Label>Components (leave empty to run all sequentially in one stack)</Label>
                <div className="flex flex-wrap gap-2">
                  {verifiableComponents.map((c) => {
                    const active = selectedComponents.includes(c.id);
                    return (
                      <button
                        key={c.id}
                        type="button"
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
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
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
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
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
                  value={prNumberRaw}
                  onChange={(e) => setPrNumberRaw(e.target.value)}
                  placeholder="123"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="e2e-specs">Spec Paths (optional, comma or newline separated)</Label>
              <Input
                id="e2e-specs"
                value={specPathsRaw}
                onChange={(e) => setSpecPathsRaw(e.target.value)}
                placeholder="e2e/auth.spec.ts"
              />
            </div>

            {prNumberRaw.trim() && (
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

            {formError && (
              <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {formError}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={startMutation.isPending}>
                {startMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Launch E2E Run
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

import { Loader2, Terminal } from "lucide-react";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { E2E_RUNS_LIST_LIMIT, type useProjectE2eRuns } from "~/lib/e2e-query";
import { E2eRunsTable } from "./E2eRunsTable";

export interface E2eRunsSectionProps {
  slug: string;
  runsQuery: ReturnType<typeof useProjectE2eRuns>;
}

/** The project's recent standalone E2E runs, with loading, error, and empty states. */
export function E2eRunsSection({ slug, runsQuery }: E2eRunsSectionProps) {
  return (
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
        <ErrorBanner
          size="sm"
          className="rounded-lg"
          action={
            <Button variant="outline" size="sm" onClick={() => void runsQuery.refetch()} disabled={runsQuery.isFetching}>
              Retry
            </Button>
          }
        >
          Could not load E2E runs: {runsQuery.error.message}
        </ErrorBanner>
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
        <E2eRunsTable runs={runsQuery.data} />
      )}
    </Section>
  );
}

import { Archive, Trash2 } from "lucide-react";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";

export function DangerZoneSection({
  archived,
  onArchive,
  archiving,
  archiveError,
  onOpenDelete,
}: {
  archived: boolean;
  onArchive: () => void;
  archiving: boolean;
  archiveError: string | null;
  onOpenDelete: () => void;
}) {
  return (
    <Section id="danger-zone" title="Danger Zone" className="scroll-mt-28 lg:col-span-2">
      <div className="flex flex-col gap-3">
        {!archived && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
            <div>
              <p className="text-sm font-medium">Archive this project</p>
              <p className="text-xs text-muted-foreground">
                Hide this project from active views and block new Tasks while keeping historical Tasks, Runs, and Artifacts intact.
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={onArchive} disabled={archiving}>
              <Archive aria-hidden /> {archiving ? "Archiving…" : "Archive Project"}
            </Button>
          </div>
        )}

        {archiveError && (
          <ErrorBanner className="rounded-lg">Could not archive project: {archiveError}</ErrorBanner>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50/40 p-3">
          <div>
            <p className="text-sm font-medium text-red-900">Delete permanently</p>
            <p className="text-xs text-red-800">
              Permanently delete this project and cascade-remove all Tasks, Runs, Artifacts, Deployments, and Secrets.
            </p>
          </div>
          <Button type="button" variant="destructive" size="sm" onClick={onOpenDelete}>
            <Trash2 aria-hidden /> Delete Permanently
          </Button>
        </div>
      </div>
    </Section>
  );
}

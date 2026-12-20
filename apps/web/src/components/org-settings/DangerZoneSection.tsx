import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Section } from "~/components/Section";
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
import { useDeleteOrg } from "~/lib/org-query";

export function DangerZoneSection({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmSlug, setConfirmSlug] = useState("");
  const deleteOrg = useDeleteOrg(orgId);

  const handleOpenChange = (open: boolean) => {
    if (!open && deleteOrg.isPending) return;
    setDeleteOpen(open);
    deleteOrg.reset();
    if (!open) {
      setConfirmSlug("");
    }
  };

  return (
    <Section title="Danger Zone">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">Delete this organization</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Permanently remove <span className="font-mono text-foreground">{orgSlug}</span> and all its projects,
            tasks, secrets, GitHub App installations, and MCP tokens. This cannot be undone.
          </p>
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          data-testid="delete-org-open-btn"
          onClick={() => {
            deleteOrg.reset();
            setConfirmSlug("");
            setDeleteOpen(true);
          }}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden />
          Delete Organization
        </Button>
      </div>

      <Dialog open={deleteOpen} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete organization permanently</DialogTitle>
            <DialogDescription>
              This permanently deletes <span className="font-mono font-semibold text-foreground">{orgSlug}</span> and
              all its projects, tasks, secrets, installations, and MCP tokens. Type the organization slug to confirm.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="delete-org-confirm-slug">Organization slug</Label>
            <Input
              id="delete-org-confirm-slug"
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder={orgSlug}
              className="font-mono text-xs"
            />
            {deleteOrg.isError && (
              <p role="alert" className="text-xs text-red-600">
                {deleteOrg.error.message}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={deleteOrg.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={confirmSlug !== orgSlug || deleteOrg.isPending}
              onClick={() => deleteOrg.mutate()}
            >
              {deleteOrg.isPending ? "Deleting…" : "Delete organization permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

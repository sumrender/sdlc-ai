import { useEffect, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";

/** One pending confirmation: what is about to happen and how to do it. */
export interface ConfirmRequest {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  /** Label shown on the confirm button while `run` is in flight. */
  pendingLabel?: string;
  /** Defaults to true: these dialogs guard irreversible actions. */
  destructive?: boolean;
  /** Performs the action. A rejection keeps the dialog open and shows the error. */
  run: () => Promise<unknown>;
}

export interface ConfirmDialogProps {
  /** The action awaiting confirmation, or `null` when the dialog is closed. */
  request: ConfirmRequest | null;
  onClose: () => void;
  testId?: string;
}

/**
 * Confirmation step for irreversible single-click actions (revoke, delete,
 * remove, disconnect). Mirrors the delete Task / delete Project dialogs:
 * nothing happens until the user confirms, and a failure is shown in place.
 */
export function ConfirmDialog({ request, onClose, testId = "confirm-dialog" }: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keep the last request rendered while the dialog animates closed.
  const [shown, setShown] = useState<ConfirmRequest | null>(request);

  useEffect(() => {
    if (request) {
      setShown(request);
      setError(null);
      setPending(false);
    }
  }, [request]);

  const handleOpenChange = (next: boolean) => {
    if (next || pending) return;
    onClose();
  };

  const handleConfirm = async () => {
    if (!request || pending) return;
    setPending(true);
    setError(null);
    try {
      await request.run();
      setPending(false);
      onClose();
    } catch (err) {
      setPending(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const view = request ?? shown;

  return (
    <Dialog open={request !== null} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md" data-testid={testId}>
        <DialogHeader>
          <DialogTitle>{view?.title ?? "Confirm"}</DialogTitle>
          <DialogDescription asChild>
            <div className="text-sm text-muted-foreground">{view?.description}</div>
          </DialogDescription>
        </DialogHeader>

        {error && (
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={pending}
            data-testid={`${testId}-cancel-btn`}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={view?.destructive === false ? "default" : "destructive"}
            disabled={pending}
            onClick={() => void handleConfirm()}
            data-testid={`${testId}-confirm-btn`}
          >
            {pending ? (view?.pendingLabel ?? "Working…") : (view?.confirmLabel ?? "Confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

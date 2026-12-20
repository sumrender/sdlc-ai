import { Button } from "~/components/ui/button";

/** Inline load failure with a Retry button, used at the top of the MCP tables. */
export function LoadErrorRow({
  label,
  error,
  onRetry,
  retrying,
}: {
  label: string;
  error: unknown;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-xs text-red-600">
      <span>
        {label}: {error instanceof Error ? error.message : String(error)}
      </span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
        Retry
      </Button>
    </div>
  );
}

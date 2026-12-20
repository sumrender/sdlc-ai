import { Check, Copy } from "lucide-react";
import { Button } from "~/components/ui/button";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";

export interface CopyButtonProps {
  value: string;
  label?: string;
  /**
   * Id of the element showing `value`. When the clipboard is unavailable its
   * text is selected and a hint is shown, so one-time values (invite links,
   * raw tokens) can still be copied by hand.
   */
  fallbackTargetId?: string;
}

export function CopyButton({ value, label = "Copy", fallbackTargetId }: CopyButtonProps) {
  const { state, copy } = useCopyToClipboard({ fallbackTargetId });

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void copy(value)}
        title={state === "failed" ? COPY_FAILED_HINT : undefined}
        className="shrink-0"
      >
        {state === "copied" ? (
          <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
      </Button>
      <span className="sr-only" role="status" aria-live="polite">
        {state === "copied" ? "Copied to clipboard" : state === "failed" && !fallbackTargetId ? COPY_FAILED_HINT : ""}
      </span>
      {state === "failed" && fallbackTargetId && (
        <span role="alert" className="basis-full text-[11px] font-medium text-red-700">
          {COPY_FAILED_HINT}
        </span>
      )}
    </>
  );
}

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "../../lib/utils";

export interface CopyButtonProps {
  value: string;
  label?: string;
  className?: string;
}

export function CopyButton({ value, label = "Copy", className }: CopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status === "idle") return;
    const id = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(id);
  }, [status]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={status === "copied" ? "Copied to clipboard" : label}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground",
        status === "copied" && "border-emerald-200 bg-emerald-50 text-emerald-800",
        status === "failed" && "border-red-200 bg-red-50 text-red-700",
        className,
      )}
    >
      {status === "copied" ? (
        <>
          <Check className="h-3.5 w-3.5" aria-hidden />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" aria-hidden />
          <span>{status === "failed" ? "Copy failed" : label}</span>
        </>
      )}
    </button>
  );
}

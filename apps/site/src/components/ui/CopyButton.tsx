import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "../../lib/utils";

export interface CopyButtonProps {
  value: string;
  label?: string;
  tone?: "light" | "dark";
  className?: string;
}

export function CopyButton({ value, label = "Copy", tone = "light", className }: CopyButtonProps) {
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
    <>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={status === "copied" ? "Copied to clipboard" : label}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-xs font-medium transition-colors",
          tone === "dark"
            ? "border-white/15 bg-white/10 text-stone-200 hover:bg-white/20 hover:text-white"
            : "border-border bg-card text-muted-foreground hover:bg-secondary hover:text-foreground",
          status === "copied" &&
            (tone === "dark"
              ? "border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
              : "border-emerald-200 bg-emerald-50 text-emerald-800"),
          status === "failed" &&
            (tone === "dark"
              ? "border-red-500/40 bg-red-500/20 text-red-300"
              : "border-red-200 bg-red-50 text-red-700"),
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
      <span className="sr-only" role="status" aria-live="polite">
        {status === "copied" ? "Copied to clipboard" : status === "failed" ? "Copy failed" : ""}
      </span>
    </>
  );
}

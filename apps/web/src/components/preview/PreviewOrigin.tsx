import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useCopyToClipboard } from "~/lib/clipboard";
import { cn } from "~/lib/utils";
import { formatPreviewHost } from "./preview-format";

export interface OriginCopier {
  isCopied: (url: string) => boolean;
  copy: (url: string) => Promise<void>;
  failed: boolean;
}

/** Copies a preview URL's origin and tracks which URL was copied, so several copy buttons can share it. */
export function useOriginCopier(): OriginCopier {
  const clipboard = useCopyToClipboard();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  return {
    isCopied: (url) => clipboard.state === "copied" && copiedUrl === url,
    copy: async (url) => {
      let textToCopy = url;
      try {
        textToCopy = new URL(url).origin;
      } catch {
        textToCopy = url;
      }
      const ok = await clipboard.copy(textToCopy);
      setCopiedUrl(ok ? url : null);
    },
    failed: clipboard.state === "failed",
  };
}

export interface PreviewOriginProps {
  url: string;
  copyLabel: string;
  copier: OriginCopier;
  /** Lets a long host wrap instead of overflowing its row. */
  wrap?: boolean;
}

/** A preview's host with a button that copies its origin. */
export function PreviewOrigin({ url, copyLabel, copier, wrap = false }: PreviewOriginProps) {
  const copied = copier.isCopied(url);
  return (
    <>
      <span className={cn("font-mono text-xs text-foreground", wrap && "min-w-0 break-all")} title={url}>
        {formatPreviewHost(url)}
      </span>
      <button
        type="button"
        onClick={() => void copier.copy(url)}
        aria-label={copyLabel}
        title={copied ? "Copied origin" : copyLabel}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
      </button>
    </>
  );
}

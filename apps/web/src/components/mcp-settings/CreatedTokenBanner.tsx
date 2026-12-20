import { AlertTriangle, X } from "lucide-react";
import type { McpTokenDto } from "@sdlc-ai/shared";
import { CopyButton } from "~/components/CopyButton";

export interface CreatedMcpToken {
  token: McpTokenDto;
  rawToken: string;
}

/** One-time display of a freshly created raw Bearer token. */
export function CreatedTokenBanner({ created, onDismiss }: { created: CreatedMcpToken; onDismiss: () => void }) {
  return (
    <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden />
          <div className="min-w-0">
            <p className="text-[13px] font-semibold">Token &ldquo;{created.token.name}&rdquo; created — copy it now</p>
            <p className="mt-0.5 text-xs text-amber-900">
              This raw Bearer token is shown only once and is pre-filled in the setup snippets below until you dismiss
              this banner.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss token banner"
          className="rounded p-1 text-amber-800 hover:bg-amber-200/60"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code
          id="mcp-created-token-value"
          className="min-w-0 flex-1 select-all break-all rounded border border-amber-300 bg-white px-3 py-1.5 font-mono text-xs text-foreground"
        >
          {created.rawToken}
        </code>
        <CopyButton value={created.rawToken} label="Copy token" fallbackTargetId="mcp-created-token-value" />
      </div>
    </div>
  );
}

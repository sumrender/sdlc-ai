import { ExternalLink, Loader2 } from "lucide-react";
import type { DeployProvider, DeploymentDto, DeploymentStatus as Status } from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { formatTime, safeHttpUrl } from "~/lib/task-detail";

const VARIANT: Record<Status, NonNullable<BadgeProps["variant"]>> = {
  PENDING: "secondary",
  BUILDING: "info",
  LIVE: "success",
  FAILED: "destructive",
  TIMED_OUT: "destructive",
};

const PROVIDER_LABEL: Record<DeployProvider, string> = {
  "cloudflare-worker": "Cloudflare Worker",
  render: "Render",
  "github-actions": "GitHub Actions",
  "http-health": "HTTP Health",
};

function formatDeployUrlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export interface DeploymentStatusProps {
  deployments: readonly DeploymentDto[];
}

/** One live status row per touched Deploy Target, with the public origin once known. */
export function DeploymentStatus({ deployments }: DeploymentStatusProps) {
  if (deployments.length === 0) {
    return <p className="text-sm text-muted-foreground">No Deploy Target has been triggered for this Task.</p>;
  }
  return (
    <ul className="flex flex-col divide-y divide-border">
      {deployments.map((d) => {
        const inProgress = d.status === "PENDING" || d.status === "BUILDING";
        return (
          <li key={d.id} className="flex flex-wrap items-center gap-3 py-2.5 first:pt-0 last:pb-0">
            <span className="font-mono text-xs font-semibold">{d.targetId}</span>
            <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{d.componentId}</span>
            <span className="text-xs text-muted-foreground">{PROVIDER_LABEL[d.provider]}</span>
            <Badge variant={VARIANT[d.status]} className="gap-1">
              {inProgress && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
              {d.status.replace("_", " ")}
            </Badge>
            <span className="font-mono text-xs text-muted-foreground" title={d.commitSha}>
              {d.commitSha.slice(0, 7)}
            </span>
            {d.providerRef && <span className="font-mono text-[11px] text-muted-foreground">{d.providerRef}</span>}
            <span className="ml-auto flex items-center gap-3 text-xs">
              {d.lastPolledAt && <span className="text-muted-foreground">polled {formatTime(d.lastPolledAt)}</span>}
              {d.url &&
                (() => {
                  const safeUrl = safeHttpUrl(d.url);
                  if (!safeUrl) {
                    return (
                      <span className="text-muted-foreground" title={d.url}>
                        {formatDeployUrlHost(d.url)}
                      </span>
                    );
                  }
                  return (
                    <a href={safeUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-blue-700 hover:underline">
                      {formatDeployUrlHost(safeUrl)} <ExternalLink className="h-3 w-3" aria-hidden />
                    </a>
                  );
                })()}
            </span>
            {d.error && <p className="basis-full text-xs text-red-600">{d.error}</p>}
          </li>
        );
      })}
    </ul>
  );
}

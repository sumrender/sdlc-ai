import { Check, Copy, ExternalLink } from "lucide-react";
import type { ProjectSettings } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import { formatDateTime } from "~/lib/task-detail";
import { Row } from "./shared";

export function ProjectOverviewSection({ settings }: { settings: ProjectSettings }) {
  const { project, mainPreview } = settings;
  const config = project.config;
  const repoUrl = `https://github.com/${project.owner}/${project.repo}`;
  const mainOriginCopy = useCopyToClipboard();

  const mainPreviewOrigin = (() => {
    if (!mainPreview?.mainUrl) return null;
    try {
      return new URL(mainPreview.mainUrl).origin;
    } catch {
      return mainPreview.mainUrl;
    }
  })();

  const handleCopyMainOrigin = async () => {
    if (!mainPreviewOrigin) return;
    await mainOriginCopy.copy(mainPreviewOrigin);
  };

  return (
    <Section id="overview" title="Project" className="scroll-mt-28">
      <dl className="grid gap-y-2.5 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
        <Row label="Name">{project.name}</Row>
        <Row label="Slug">
          <span className="break-all font-mono text-xs">{project.slug}</span>
        </Row>
        <Row label="Repository">
          <a href={repoUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 break-all font-mono text-xs text-blue-700 hover:underline">
            {project.owner}/{project.repo} <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
          </a>
        </Row>
        <Row label="Default branch">
          <span className="font-mono text-xs">{project.defaultBranch}</span>
        </Row>
        <Row label="Config revision">
          <span className="font-mono text-xs">
            v{config.version} · {project.configHash.slice(0, 12)}
          </span>
        </Row>
        <Row label="Registered">{formatDateTime(project.createdAt)}</Row>
        {config.preview?.enabled && mainPreviewOrigin && (
          <Row label="Main Preview">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-mono text-xs">{mainPreviewOrigin}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  onClick={() => void handleCopyMainOrigin()}
                >
                  {mainOriginCopy.state === "copied" ? (
                    <Check className="h-3 w-3" aria-hidden />
                  ) : (
                    <Copy className="h-3 w-3" aria-hidden />
                  )}
                  {mainOriginCopy.state === "copied" ? "Copied" : "Copy"}
                </Button>
              </div>
              {mainOriginCopy.state === "failed" && (
                <p role="alert" className="text-[11px] text-red-600">
                  {COPY_FAILED_HINT}
                </p>
              )}
              <span className="text-xs text-muted-foreground">
                Register this fixed origin once in Google Cloud OAuth, then promote any task preview to test sign-in flows here.
              </span>
            </div>
          </Row>
        )}
      </dl>
    </Section>
  );
}

import { useMemo } from "react";
import { Check, Copy, Sparkles, Wand2 } from "lucide-react";
import { buildConfigGeneratorPrompt, type AvailableModel, type ProjectConfigV3 } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { COPY_FAILED_HINT, useCopyToClipboard } from "~/lib/clipboard";
import { partitionModelsByTier, type PartitionedModels } from "~/lib/models";
import { useAvailableModels } from "~/lib/settings-query";
import type { ConfigParseResult } from "./config-json";
import { ConfigSummaryPreview } from "./ConfigSummaryPreview";
import { Field } from "./Field";
import { STARTER_TEMPLATES } from "./starter-templates";

export interface ConfigManifestEditorProps {
  configJson: string;
  configResult: ConfigParseResult;
  /** Replaces the manifest JSON text (typing, formatting, templates, model pickers). */
  onConfigJsonChange: (nextJson: string) => void;
  /** Repository coordinates used to tailor the coding-agent prompt. */
  owner: string;
  repo: string;
  defaultBranch: string;
  /** Project whose model catalogue is listed (undefined while creating). */
  projectId: string | undefined;
  /** Model options render only after hydration to keep SSR markup stable. */
  hydrated: boolean;
}

/** Project Manifest (v3) editor: agent prompt, summary, model pickers, starter templates and JSON. */
export function ConfigManifestEditor({
  configJson,
  configResult,
  onConfigJsonChange,
  owner,
  repo,
  defaultBranch,
  projectId,
  hydrated,
}: ConfigManifestEditorProps) {
  const promptCopy = useCopyToClipboard();
  const modelsQuery = useAvailableModels(projectId);
  const availableModels = hydrated ? (modelsQuery.data?.models ?? []) : [];
  const partitionedModels = useMemo(() => partitionModelsByTier(availableModels), [availableModels]);

  const agentConfigPrompt = useMemo(
    () =>
      buildConfigGeneratorPrompt({
        owner: owner.trim() || undefined,
        repo: repo.trim() || undefined,
        defaultBranch: defaultBranch.trim() || undefined,
      }),
    [owner, repo, defaultBranch],
  );

  const handleCopyAgentPrompt = async () => {
    await promptCopy.copy(agentConfigPrompt);
  };

  const handleFormatJson = () => {
    try {
      const parsed: unknown = JSON.parse(configJson);
      onConfigJsonChange(JSON.stringify(parsed, null, 2));
    } catch {
      // Syntax error is already shown inline by configResult.
    }
  };

  const currentModels = configResult.ok ? configResult.config.agent.models : null;

  const handleAgentModelChange = (role: "developer" | "fast", nextModelId: string) => {
    if (!configResult.ok) return;
    const nextConfig: ProjectConfigV3 = {
      ...configResult.config,
      agent: {
        ...configResult.config.agent,
        models: {
          ...configResult.config.agent.models,
          [role]: nextModelId,
        },
      },
    };
    onConfigJsonChange(JSON.stringify(nextConfig, null, 2));
  };

  return (
    <Section
      title="Pipeline & Project Configuration (v3)"
      aside={
        <div className="flex items-center gap-2">
          {configResult.ok ? (
            <Badge variant="success" data-testid="project-config-status">
              Valid v3 config
            </Badge>
          ) : configResult.empty ? (
            <Badge variant="secondary" data-testid="project-config-status">
              Config required
            </Badge>
          ) : (
            <Badge variant="destructive" data-testid="project-config-status">
              Invalid config
            </Badge>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div
          data-testid="config-agent-prompt-card"
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/30 p-3.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />
                <span>Generate Config with Your Coding Agent</span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Copy this prompt (includes schema rules and a generic reference config) into your coding agent inside your repository, then paste the generated JSON below.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="copy-config-agent-prompt-btn"
              onClick={() => void handleCopyAgentPrompt()}
            >
              {promptCopy.state === "copied" ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden />
              )}
              {promptCopy.state === "copied" ? "Copied Prompt" : "Copy Agent Prompt"}
            </Button>
          </div>
          {promptCopy.state === "failed" && (
            <p role="alert" className="text-xs text-red-600">
              {COPY_FAILED_HINT}
            </p>
          )}
          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              Preview agent prompt &amp; config reference
            </summary>
            <pre
              data-testid="config-agent-prompt-preview"
              className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-3 font-mono text-[11px] leading-relaxed text-foreground"
            >
              {agentConfigPrompt}
            </pre>
          </details>
        </div>

        {configResult.ok && <ConfigSummaryPreview config={configResult.config} />}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Developer Model"
            htmlFor="pf-model-developer"
            hint="Synced with agent.models.developer in the Config JSON below."
          >
            <select
              id="pf-model-developer"
              data-testid="project-developer-model-select"
              disabled={!currentModels}
              value={currentModels?.developer ?? ""}
              onChange={(e) => handleAgentModelChange("developer", e.target.value)}
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            >
              {renderGroupedModelOptions(currentModels?.developer, availableModels, partitionedModels)}
            </select>
          </Field>
          <Field
            label="Fast Model"
            htmlFor="pf-model-fast"
            hint="Synced with agent.models.fast in the Config JSON below."
          >
            <select
              id="pf-model-fast"
              data-testid="project-fast-model-select"
              disabled={!currentModels}
              value={currentModels?.fast ?? ""}
              onChange={(e) => handleAgentModelChange("fast", e.target.value)}
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-xs shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            >
              {renderGroupedModelOptions(currentModels?.fast, availableModels, partitionedModels)}
            </select>
          </Field>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5" data-testid="project-starter-templates">
            <span className="text-xs font-medium text-muted-foreground">Quick Starter Templates:</span>
            {STARTER_TEMPLATES.map((tpl) => (
              <Button
                key={tpl.id}
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                title={tpl.description}
                data-testid={`project-starter-template-${tpl.id}`}
                onClick={() => onConfigJsonChange(JSON.stringify(tpl.config, null, 2))}
              >
                {tpl.label}
              </Button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="pf-config-json">Project Manifest JSON</Label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="project-format-json-btn"
                onClick={handleFormatJson}
                disabled={configResult.empty || (!configResult.ok && Boolean(configResult.syntaxError))}
              >
                <Wand2 className="h-3.5 w-3.5" aria-hidden /> Format JSON
              </Button>
            </div>
            <Textarea
              id="pf-config-json"
              data-testid="project-config-editor"
              value={configJson}
              onChange={(e) => onConfigJsonChange(e.target.value)}
              placeholder='Choose a starter template above or paste your Project Manifest JSON here (e.g. { "version": 3, "components": [...], "pipeline": [...] })'
              rows={20}
              spellCheck={false}
              className="font-mono text-xs leading-5"
            />
          </div>
        </div>

        {!configResult.ok && !configResult.empty && (
          <ErrorBanner data-testid="project-config-errors" className="flex flex-col gap-1 rounded-lg p-3">
            {configResult.syntaxError ? (
              <p>JSON syntax error: {configResult.syntaxError}</p>
            ) : (
              configResult.issues.map((issue, idx) => (
                <p key={`${issue.path}-${idx}`}>
                  <span className="font-mono font-semibold">{issue.path}</span>: {issue.message}
                </p>
              ))
            )}
          </ErrorBanner>
        )}
      </div>
    </Section>
  );
}

function renderGroupedModelOptions(
  currentModelId: string | undefined,
  availableModels: readonly AvailableModel[],
  grouped: PartitionedModels,
) {
  return (
    <>
      {currentModelId && !availableModels.some((m) => m.id === currentModelId) && (
        <option value={currentModelId}>{currentModelId} (Custom)</option>
      )}
      {grouped.go.length > 0 && (
        <optgroup label="OpenCode Go">
          {grouped.go.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label} (Go)
            </option>
          ))}
        </optgroup>
      )}
      {grouped.free.length > 0 && (
        <optgroup label="Free Models">
          {grouped.free.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label} (Free)
            </option>
          ))}
        </optgroup>
      )}
      {grouped.paid.length > 0 && (
        <optgroup label="OpenCode Zen (Pay-as-you-go)">
          {grouped.paid.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

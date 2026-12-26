import { Loader2, Play } from "lucide-react";
import type { VerifyCaptureMode } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { ErrorBanner } from "~/components/ui/error-banner";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import type { E2eLaunchForm } from "./use-e2e-launch-form";

const SELECT_CLASS =
  "h-9 w-full rounded-lg border border-input bg-card px-3 py-1 text-sm shadow-sm transition-colors focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50";

function CaptureModeSelect({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: VerifyCaptureMode;
  onChange: (mode: VerifyCaptureMode) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value as VerifyCaptureMode)}
        className={SELECT_CLASS}
      >
        <option value="retain-on-failure">On failure only</option>
        <option value="on">Always (every test)</option>
        <option value="off">Off</option>
      </select>
    </div>
  );
}

function ComponentPicker({
  componentIds,
  selected,
  onToggle,
}: {
  componentIds: readonly string[];
  selected: readonly string[];
  onToggle: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label id="e2e-components-label">
        Components (leave empty to run all sequentially in one stack)
      </Label>
      <div
        role="group"
        aria-labelledby="e2e-components-label"
        className="flex flex-wrap gap-2"
      >
        {componentIds.map((id) => {
          const active = selected.includes(id);
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(id)}
              className={`rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-secondary/40 text-foreground hover:bg-secondary"
              }`}
            >
              {id}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface RunE2eDialogProps {
  form: E2eLaunchForm;
  defaultBranch: string;
  /** Components that define a `verify` block and can therefore be selected. */
  componentIds: readonly string[];
}

export function RunE2eDialog({ form, defaultBranch, componentIds }: RunE2eDialogProps) {
  const { values } = form;
  return (
    <Dialog open={form.open} onOpenChange={form.setOpen}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Run Ephemeral E2E Environment</DialogTitle>
          <DialogDescription>
            Boots an isolated container + sidecars from your project manifest, executes the selected verify suite(s), captures artifacts, and tears down cleanly.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void form.submit(e)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="e2e-ref">Git Branch, Tag, or Commit Ref</Label>
            <Input
              id="e2e-ref"
              value={values.ref}
              onChange={(e) => form.update({ ref: e.target.value })}
              placeholder={defaultBranch}
            />
          </div>

          {componentIds.length > 1 && (
            <ComponentPicker
              componentIds={componentIds}
              selected={values.selectedComponents}
              onToggle={form.toggleComponent}
            />
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <CaptureModeSelect
              id="e2e-video"
              label="Video Capture"
              value={values.videoMode}
              onChange={(videoMode) => form.update({ videoMode })}
            />
            <CaptureModeSelect
              id="e2e-trace"
              label="Trace Capture"
              value={values.traceMode}
              onChange={(traceMode) => form.update({ traceMode })}
            />
          </div>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={values.htmlReport}
              onChange={(e) => form.update({ htmlReport: e.target.checked })}
              className="h-4 w-4 rounded border-input"
            />
            Generate Playwright HTML Report
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="e2e-grep">Playwright --grep (optional)</Label>
              <Input
                id="e2e-grep"
                value={values.grep}
                onChange={(e) => form.update({ grep: e.target.value })}
                placeholder="@smoke"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="e2e-pr">PR Number (optional)</Label>
              <Input
                id="e2e-pr"
                inputMode="numeric"
                value={values.prNumberRaw}
                onChange={(e) => form.update({ prNumberRaw: e.target.value })}
                placeholder="123"
                aria-invalid={Boolean(form.prValidation.error)}
                aria-describedby={form.prValidation.error ? "e2e-pr-error" : undefined}
              />
              {form.prValidation.error && (
                <p id="e2e-pr-error" role="alert" className="text-xs text-red-700">
                  {form.prValidation.error}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="e2e-specs">Spec Paths (optional, comma or newline separated)</Label>
            <Textarea
              id="e2e-specs"
              rows={2}
              value={values.specPathsRaw}
              onChange={(e) => form.update({ specPathsRaw: e.target.value })}
              placeholder={"e2e/auth.spec.ts\ne2e/checkout.spec.ts"}
              className="min-h-0 rounded-lg bg-card focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-ring/30"
            />
          </div>

          {form.prValidation.value != null && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={values.postPrComment}
                onChange={(e) => form.update({ postPrComment: e.target.checked })}
                className="h-4 w-4 rounded border-input"
              />
              Post E2E summary & report links as a PR comment
            </label>
          )}

          {form.error && form.error !== form.prValidation.error && (
            <ErrorBanner>{form.error}</ErrorBanner>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => form.setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={form.isPending || Boolean(form.prValidation.error)}>
              {form.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
              Launch E2E Run
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

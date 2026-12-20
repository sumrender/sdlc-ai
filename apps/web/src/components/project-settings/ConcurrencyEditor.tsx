import { useEffect, useState, type FormEvent } from "react";
import { MAX_CONCURRENT_TASKS_LIMIT, type ProjectSettings } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useUpdateMaxConcurrentTasks } from "~/lib/settings-query";

export function ConcurrencyEditor({ settings }: { settings: ProjectSettings }) {
  const saved = settings.maxConcurrentTasks;
  const [value, setValue] = useState(String(saved));
  const [savedNotice, setSavedNotice] = useState(false);
  const mutation = useUpdateMaxConcurrentTasks(settings.project.id, settings.project.slug);
  const dirty = value.trim() !== String(saved);

  // Follow the server value (after a save here, or a change made elsewhere).
  // The editor is deliberately not re-keyed on the limit: remounting on every
  // save discarded the mutation state, so "Limit saved." could never render.
  useEffect(() => {
    setValue(String(saved));
  }, [saved]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  // `parseInt` would accept "3.7" (as 3) and "1e1" (as 1); only plain digits are a whole number.
  const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_CONCURRENT_TASKS_LIMIT;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dirty || !valid || mutation.isPending) return;
    mutation.mutate(parsed, {
      onSuccess: () => setSavedNotice(true),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        {settings.activeTaskCount} of {settings.maxConcurrentTasks} project slots in use ({settings.orgActiveTaskCount} of{" "}
        {settings.maxOrgConcurrentTasks} org-wide). Lowering the limit never stops running Tasks; it only blocks new Starts.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="max-concurrent-tasks" className="text-xs text-muted-foreground">
          Max concurrent tasks (1–{MAX_CONCURRENT_TASKS_LIMIT})
        </label>
        <Input
          id="max-concurrent-tasks"
          type="number"
          min={1}
          max={MAX_CONCURRENT_TASKS_LIMIT}
          className="w-24"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setSavedNotice(false);
          }}
        />
        <Button type="submit" size="sm" disabled={!dirty || !valid || mutation.isPending}>
          {mutation.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
      {!valid && (
        <p role="alert" className="text-xs text-red-600">
          Enter a whole number between 1 and {MAX_CONCURRENT_TASKS_LIMIT}.
        </p>
      )}
      {mutation.isError && (
        <p role="alert" className="text-xs text-red-600">
          Could not save the limit: {mutation.error.message}
        </p>
      )}
      {savedNotice && !dirty && (
        <p role="status" className="text-xs text-emerald-700">
          Limit saved.
        </p>
      )}
    </form>
  );
}

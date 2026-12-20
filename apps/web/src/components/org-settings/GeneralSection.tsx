import { useEffect, useRef, useState, type FormEvent } from "react";
import { MAX_CONCURRENT_TASKS_LIMIT, MaxConcurrentTasksSchema } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useUpdateOrg } from "~/lib/org-query";

export function GeneralSection({
  orgId,
  initialName,
  initialSlug,
  initialMaxConcurrentTasks,
  dekVersion,
  hasEfsAccessPoint,
  isAdmin,
}: {
  orgId: string;
  initialName: string;
  initialSlug: string;
  initialMaxConcurrentTasks: number;
  dekVersion?: number;
  hasEfsAccessPoint?: boolean;
  isAdmin: boolean;
}) {
  const [name, setName] = useState(initialName);
  const [maxConcurrent, setMaxConcurrent] = useState(String(initialMaxConcurrentTasks));
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setName(initialName);
  }, [initialName]);

  useEffect(() => {
    setMaxConcurrent(String(initialMaxConcurrentTasks));
  }, [initialMaxConcurrentTasks]);

  useEffect(
    () => () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const updateOrg = useUpdateOrg(orgId);

  // `parseInt` would accept "3.7" (as 3) and "1e1" (as 1); only plain digits are a whole number.
  const parsedMax = /^\d+$/.test(maxConcurrent.trim()) ? Number(maxConcurrent.trim()) : Number.NaN;
  const maxValid = MaxConcurrentTasksSchema.safeParse(parsedMax).success;
  const isDirty = name.trim() !== initialName.trim() || parsedMax !== initialMaxConcurrentTasks;
  const canSave = isAdmin && isDirty && Boolean(name.trim()) && maxValid && !updateOrg.isPending;

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    setSavedNotice(false);
    updateOrg.mutate(
      { name: name.trim(), maxConcurrentTasks: parsedMax },
      {
        onSuccess: () => {
          setSavedNotice(true);
          savedTimerRef.current = setTimeout(() => setSavedNotice(false), 2500);
        },
      },
    );
  };

  return (
    <Section
      title="General"
      aside={
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {dekVersion !== undefined && (
            <Badge
              variant="outline"
              className="font-mono text-[10px]"
              title="Data Encryption Key version used to envelope-encrypt organization secrets"
            >
              DEK v{dekVersion}
            </Badge>
          )}
          {hasEfsAccessPoint && (
            <Badge
              variant="success"
              className="text-[10px]"
              title="Organization workspaces use a dedicated isolated Amazon EFS access point"
            >
              EFS isolated
            </Badge>
          )}
        </div>
      }
    >
      <form onSubmit={handleSave} className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-name" className="text-xs font-medium">
              Organization Name
            </Label>
            <Input
              id="org-name"
              data-testid="org-settings-name-input"
              value={name}
              disabled={!isAdmin}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-slug" className="text-xs font-medium">
              Slug
            </Label>
            <Input id="org-slug" value={initialSlug} disabled className="font-mono text-xs" />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="org-max-concurrent" className="text-xs font-medium">
              Org Concurrency Cap (1–{MAX_CONCURRENT_TASKS_LIMIT})
            </Label>
            <Input
              id="org-max-concurrent"
              data-testid="org-settings-concurrency-input"
              type="number"
              min={1}
              max={MAX_CONCURRENT_TASKS_LIMIT}
              value={maxConcurrent}
              disabled={!isAdmin}
              onChange={(e) => setMaxConcurrent(e.target.value)}
            />
          </div>
        </div>

        {!maxValid && (
          <p role="alert" className="text-xs text-red-600">
            Concurrency cap must be a whole number between 1 and {MAX_CONCURRENT_TASKS_LIMIT}.
          </p>
        )}

        {updateOrg.isError && (
          <p role="alert" className="text-xs text-red-600">
            {updateOrg.error.message}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {isAdmin ? (
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" data-testid="org-settings-save-btn" disabled={!canSave}>
                {updateOrg.isPending ? "Saving…" : "Save Changes"}
              </Button>
              {savedNotice && <span className="text-xs text-emerald-700">Saved.</span>}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Only organization admins or owners can modify organization settings.
            </p>
          )}
        </div>
      </form>
    </Section>
  );
}

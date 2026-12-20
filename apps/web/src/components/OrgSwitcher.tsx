import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link } from "@tanstack/react-router";
import { Building2, Check, ChevronsUpDown, LogOut, Plus, Settings, UserRound } from "lucide-react";
import { OrgSlugSchema, slugifyOrg, type AuthMeResponse } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useQueryClient } from "@tanstack/react-query";
import { useLogout, useSwitchOrg } from "~/lib/auth-query";
import { authMeQueryKey } from "~/lib/query-keys";
import { useCreateOrg } from "~/lib/org-query";
import { cn } from "~/lib/utils";

export function OrgSwitcher({ authMe }: { authMe: AuthMeResponse }) {
  const { activeOrg, orgs } = authMe;
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const switchOrg = useSwitchOrg();

  const getMenuItems = useCallback((): HTMLElement[] => {
    if (!menuRef.current) return [];
    return Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'));
  }, []);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const items = getMenuItems();
    items[0]?.focus();
  }, [open, getMenuItems]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (evt: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(evt.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === "Escape") {
        evt.preventDefault();
        closeMenu(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, closeMenu]);

  const handleTriggerKeyDown = (evt: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!open && (evt.key === "ArrowDown" || evt.key === "ArrowUp")) {
      evt.preventDefault();
      setOpen(true);
    }
  };

  const handleMenuKeyDown = (evt: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = getMenuItems();
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);

    switch (evt.key) {
      case "ArrowDown": {
        evt.preventDefault();
        const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
        items[next]?.focus();
        break;
      }
      case "ArrowUp": {
        evt.preventDefault();
        const prev = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
        items[prev]?.focus();
        break;
      }
      case "Home": {
        evt.preventDefault();
        items[0]?.focus();
        break;
      }
      case "End": {
        evt.preventDefault();
        items[items.length - 1]?.focus();
        break;
      }
      case "Escape": {
        evt.preventDefault();
        closeMenu(true);
        break;
      }
      case "Tab": {
        setOpen(false);
        break;
      }
    }
  };

  return (
    <div ref={containerRef} className="relative border-b border-border px-3 py-2.5">
      <button
        ref={triggerRef}
        type="button"
        data-testid="org-switcher-trigger"
        aria-label={`Switch organization (${activeOrg.name})`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={handleTriggerKeyDown}
        disabled={switchOrg.isPending}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-secondary/40 px-2.5 py-2 text-left transition-colors hover:bg-secondary/80 disabled:opacity-60"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Building2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[12px] font-semibold text-foreground">{activeOrg.name}</span>
            <span className="block truncate font-mono text-[10px] text-muted-foreground">
              {activeOrg.slug} · {activeOrg.role}
            </span>
          </span>
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          data-testid="org-switcher-menu"
          onKeyDown={handleMenuKeyDown}
          className="absolute left-3 right-3 top-full z-40 mt-1 rounded-lg border border-border bg-card p-1.5 shadow-lg"
        >
          <p className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Organizations
          </p>
          <div className="max-h-52 overflow-y-auto">
            {orgs.map((org) => {
              const selected = org.id === activeOrg.id;
              return (
                <button
                  key={org.id}
                  type="button"
                  role="menuitem"
                  data-testid={`org-option-${org.slug}`}
                  disabled={switchOrg.isPending}
                  onClick={() => {
                    closeMenu(true);
                    if (!selected) {
                      switchOrg.mutate({ orgId: org.id });
                    }
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-secondary focus:bg-secondary focus:outline-none",
                    selected && "bg-secondary/70 font-medium",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-foreground">{org.name}</span>
                    <span className="block truncate font-mono text-[10px] text-muted-foreground">{org.slug}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                      {org.role}
                    </Badge>
                    {selected && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="my-1 border-t border-border" />

          <button
            type="button"
            role="menuitem"
            data-testid="org-switcher-create-btn"
            onClick={() => {
              setOpen(false);
              setCreateOpen(true);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-secondary focus:bg-secondary focus:outline-none"
          >
            <Plus className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            Create Organization
          </button>

          <Link
            to="/settings/org"
            role="menuitem"
            onClick={() => closeMenu(false)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus:bg-secondary focus:text-foreground focus:outline-none"
          >
            <Settings className="h-3.5 w-3.5" aria-hidden />
            Organization Settings
          </Link>
        </div>
      )}

      {switchOrg.isError && (
        <p role="alert" className="mt-1.5 text-[11px] text-red-600">
          {switchOrg.error.message}
        </p>
      )}

      <CreateOrgDialog open={createOpen} onOpenChange={setCreateOpen} />
    </div>
  );
}

function CreateOrgDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createOrg = useCreateOrg({ invalidateAuthMe: false });
  const switchOrg = useSwitchOrg();
  const queryClient = useQueryClient();
  // An organization that was created but not yet switched into (the switch
  // failed). A retry must switch to it instead of creating it again, which
  // would fail with a slug conflict.
  const createdRef = useRef<{ id: string; name: string; slug: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setName("");
      setSlug("");
      setSlugTouched(false);
      setError(null);
      createdRef.current = null;
    }
  }, [open]);

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!slugTouched) {
      setSlug(nextName.trim() ? slugifyOrg(nextName) : "");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Organization name is required.");
      return;
    }
    const trimmedSlug = slug.trim();
    if (trimmedSlug) {
      const parsedSlug = OrgSlugSchema.safeParse(trimmedSlug);
      if (!parsedSlug.success) {
        setError(parsedSlug.error.issues[0]?.message ?? "Invalid organization slug.");
        return;
      }
    }

    let orgId: string;
    const pending = createdRef.current;
    if (pending && pending.name === trimmedName && pending.slug === trimmedSlug) {
      orgId = pending.id;
    } else {
      try {
        const created = await createOrg.mutateAsync({
          name: trimmedName,
          ...(trimmedSlug ? { slug: trimmedSlug } : {}),
        });
        orgId = created.id;
        createdRef.current = { id: created.id, name: trimmedName, slug: trimmedSlug };
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    try {
      await switchOrg.mutateAsync({ orgId });
      createdRef.current = null;
      setName("");
      setSlug("");
      setSlugTouched(false);
      onOpenChange(false);
    } catch (err) {
      // The organization exists now: list it in the switcher even though the switch failed.
      void queryClient.invalidateQueries({ queryKey: authMeQueryKey });
      const reason = err instanceof Error ? err.message : String(err);
      setError(`Organization created, but switching to it failed: ${reason}. Submit again to retry the switch.`);
    }
  };

  const busy = createOrg.isPending || switchOrg.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create Organization</DialogTitle>
          <DialogDescription>
            Isolate projects, encrypted secret vaults, GitHub App installations, and MCP tokens under a separate organization.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="create-org-name">Organization Name</Label>
            <Input
              id="create-org-name"
              data-testid="create-org-name-input"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="Acme Engineering"
              autoFocus
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="create-org-slug">Slug</Label>
            <Input
              id="create-org-slug"
              data-testid="create-org-slug-input"
              value={slug}
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(e.target.value.toLowerCase());
              }}
              placeholder="acme-engineering"
              className="font-mono text-xs"
            />
            <p className="text-[11px] text-muted-foreground">Lowercase letters, numbers, and hyphens.</p>
          </div>

          {error && (
            <p role="alert" className="text-xs text-red-600">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" data-testid="create-org-submit-btn" disabled={busy}>
              {busy ? "Creating…" : "Create Organization"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SidebarUserFooter({ authMe }: { authMe: AuthMeResponse }) {
  const { user, authMode } = authMe;
  const logout = useLogout();

  return (
    <div className="mt-auto border-t border-border px-3 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {user.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt=""
              className="h-6 w-6 shrink-0 rounded-full border border-border object-cover"
            />
          ) : (
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-secondary text-muted-foreground">
              <UserRound className="h-3.5 w-3.5" aria-hidden />
            </span>
          )}
          <div className="min-w-0 leading-tight">
            <p className="truncate text-[12px] font-medium text-foreground">{user.name}</p>
            <p className="truncate font-mono text-[10px] text-muted-foreground">@{user.githubLogin}</p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="logout-btn"
          title="Sign out"
          aria-label="Sign out"
          disabled={logout.isPending}
          onClick={() => logout.mutate()}
          className="h-7 px-2 text-muted-foreground hover:text-foreground"
        >
          <LogOut className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </div>
      {logout.isError && (
        <p role="alert" className="mt-1.5 text-[11px] text-red-600">
          {logout.error instanceof Error ? logout.error.message : "Could not sign out"}
        </p>
      )}
      {authMode === "dev" && (
        <div className="mt-2 flex items-center justify-between text-[10px] text-muted-foreground">
          <span>Dev auth mode</span>
          <Link to="/login" className="text-blue-700 hover:underline">
            Switch user
          </Link>
        </div>
      )}
    </div>
  );
}

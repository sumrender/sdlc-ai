import { useState, type FormEvent } from "react";
import { Building2, LogOut } from "lucide-react";
import { OrgSlugSchema, slugifyOrg } from "@sdlc-ai/shared";
import { BrandMark } from "~/components/BrandMark";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { useLogout } from "~/lib/auth-query";
import { useCreateOrg } from "~/lib/org-query";

/**
 * Shown when the session is valid but the user belongs to no organization
 * (they left or deleted their last one). Without it the app dead-ends on a
 * raw "Could not load session" error; here they can start a new organization
 * or sign out.
 */
export function NoOrganizationScreen({ reason }: { reason: string }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Creating the organization invalidates the session query; the root route
  // then re-reads the session and renders the app.
  const createOrg = useCreateOrg();
  const logout = useLogout();

  const handleSubmit = (e: FormEvent) => {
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
    createOrg.mutate(
      { name: trimmedName, ...(trimmedSlug ? { slug: trimmedSlug } : {}) },
      { onError: (err) => setError(err.message) },
    );
  };

  const busy = createOrg.isPending || logout.isPending;

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4" data-testid="no-organization-screen">
      <div className="flex w-full max-w-md flex-col gap-4">
        <div className="flex items-center gap-2.5 px-1">
          <BrandMark size="lg" />
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">SDLC-AI</h1>
            <p className="text-xs text-muted-foreground">No organization</p>
          </div>
        </div>

        <Section title="You are not in an organization">
          <div className="flex flex-col gap-4">
            <div className="flex items-start gap-2.5 rounded-lg border border-border bg-secondary/30 p-3 text-xs">
              <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <div>
                <p className="text-foreground">
                  You are signed in, but your account no longer belongs to any organization.
                </p>
                <p className="mt-0.5 text-muted-foreground">
                  Create a new organization to continue, or ask an admin of an existing one for an invite link.
                </p>
                <p className="mt-1 font-mono text-[10px] text-muted-foreground">{reason}</p>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="no-org-name">Organization Name</Label>
                <Input
                  id="no-org-name"
                  data-testid="no-org-name-input"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (!slugTouched) setSlug(e.target.value.trim() ? slugifyOrg(e.target.value) : "");
                  }}
                  placeholder="Acme Engineering"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="no-org-slug">Slug</Label>
                <Input
                  id="no-org-slug"
                  data-testid="no-org-slug-input"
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

              {(error || logout.isError) && (
                <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {error ?? logout.error?.message}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="no-org-logout-btn"
                  disabled={busy}
                  onClick={() => logout.mutate()}
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden />
                  {logout.isPending ? "Signing out…" : "Sign out"}
                </Button>
                <Button type="submit" data-testid="no-org-create-btn" disabled={busy}>
                  {createOrg.isPending ? "Creating…" : "Create organization"}
                </Button>
              </div>
            </form>
          </div>
        </Section>
      </div>
    </div>
  );
}

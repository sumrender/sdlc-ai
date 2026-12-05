import { useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Github, KeyRound, Loader2 } from "lucide-react";
import { API_PATHS, OrgSlugSchema } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ApiRequestError, BE_ORIGIN } from "~/lib/api";
import { useAuthMe, useDevLogin } from "~/lib/auth-query";

function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return trimmed;
}

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): { returnTo?: string } => ({
    returnTo: typeof search.returnTo === "string" ? sanitizeReturnTo(search.returnTo) : undefined,
  }),
  component: LoginPage,
});

function LoginPage() {
  const { returnTo: rawReturnTo } = Route.useSearch();
  const returnTo = sanitizeReturnTo(rawReturnTo);
  const authMe = useAuthMe();
  const devLogin = useDevLogin({ navigateTo: returnTo });

  const [githubLogin, setGithubLogin] = useState("");
  const [orgSlug, setOrgSlug] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const isDevMode = authMe.data?.authMode === "dev";
  const githubOAuthEnabled = authMe.data ? authMe.data.githubOAuthEnabled : true;
  const isUnauthenticatedRequired =
    authMe.isError && authMe.error instanceof ApiRequestError && authMe.error.status === 401;
  const githubLoginUrl = `${BE_ORIGIN}${API_PATHS.authGithub}?returnTo=${encodeURIComponent(returnTo)}`;

  const handleDevSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleanLogin = githubLogin.trim();
    if (!cleanLogin) {
      setFormError("GitHub login is required.");
      return;
    }
    const cleanOrgSlug = orgSlug.trim().toLowerCase();
    if (cleanOrgSlug) {
      const parsedSlug = OrgSlugSchema.safeParse(cleanOrgSlug);
      if (!parsedSlug.success) {
        setFormError(parsedSlug.error.issues[0]?.message ?? "Invalid organization slug.");
        return;
      }
    }

    devLogin.mutate({
      githubLogin: cleanLogin,
      ...(cleanOrgSlug ? { orgSlug: cleanOrgSlug } : {}),
    });
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="flex w-full max-w-md flex-col gap-4">
        <div className="flex items-center gap-2.5 px-1">
          <span
            aria-hidden
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#f6821f] text-sm font-bold text-white"
          >
            S
          </span>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">AI powered SDLC</h1>
            <p className="text-xs text-muted-foreground">Multi-tenant control plane</p>
          </div>
        </div>

        <Section
          title="Sign in"
          aside={
            authMe.data ? (
              <Badge variant={isDevMode ? "warning" : "success"} className="text-[10px]">
                {isDevMode ? "Dev Mode" : "Authenticated"}
              </Badge>
            ) : null
          }
        >
          <div className="flex flex-col gap-4">
            {authMe.isPending && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                <span>Checking session…</span>
              </div>
            )}

            {authMe.isError && !isUnauthenticatedRequired && (
              <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                Could not reach control-plane API: {authMe.error.message}
              </p>
            )}

            {authMe.data && authMe.data.authMode === "required" && (
              <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900">
                <p>
                  Signed in as <span className="font-mono font-semibold">@{authMe.data.user.githubLogin}</span> in{" "}
                  <span className="font-semibold">{authMe.data.activeOrg.name}</span>.
                </p>
                <div>
                  <Button asChild size="sm">
                    <a href={returnTo}>Continue to Dashboard</a>
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2">
              {githubOAuthEnabled ? (
                <Button asChild className="w-full">
                  <a href={githubLoginUrl} data-testid="github-oauth-login-btn">
                    <Github className="h-4 w-4" aria-hidden />
                    Continue with GitHub
                  </a>
                </Button>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <Button type="button" disabled className="w-full">
                    <Github className="h-4 w-4" aria-hidden />
                    Continue with GitHub
                  </Button>
                  <p className="text-[11px] text-muted-foreground">
                    GitHub OAuth is not configured on this server (<code className="font-mono">GITHUB_OAUTH_CLIENT_ID</code> /{" "}
                    <code className="font-mono">GITHUB_OAUTH_CLIENT_SECRET</code> unset).
                  </p>
                </div>
              )}
            </div>

            {isDevMode && (
              <>
                <div className="relative flex items-center py-1">
                  <div className="flex-grow border-t border-border" />
                  <span className="mx-2 shrink-0 text-[11px] uppercase tracking-wide text-muted-foreground">
                    Dev Mode Quick Login
                  </span>
                  <div className="flex-grow border-t border-border" />
                </div>

                <form
                  onSubmit={handleDevSubmit}
                  data-testid="dev-login-form"
                  className="flex flex-col gap-3"
                >
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="dev-github-login" className="text-xs font-medium">
                      GitHub Login
                    </Label>
                    <Input
                      id="dev-github-login"
                      data-testid="dev-login-github-input"
                      value={githubLogin}
                      onChange={(e) => setGithubLogin(e.target.value)}
                      placeholder="alice"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="dev-org-slug" className="text-xs font-medium">
                      Organization Slug (optional)
                    </Label>
                    <Input
                      id="dev-org-slug"
                      data-testid="dev-login-org-input"
                      value={orgSlug}
                      onChange={(e) => setOrgSlug(e.target.value.toLowerCase())}
                      placeholder="org-alpha"
                      className="font-mono text-xs"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Creates or joins the organization in dev mode and sets an active session cookie.
                    </p>
                  </div>

                  {(formError || devLogin.isError) && (
                    <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                      {formError ?? devLogin.error?.message}
                    </p>
                  )}

                  <Button
                    type="submit"
                    variant="outline"
                    data-testid="dev-login-submit-btn"
                    disabled={devLogin.isPending}
                    className="w-full"
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden />
                    {devLogin.isPending ? "Signing in…" : "Sign in (Dev Mode)"}
                  </Button>
                </form>

                <div className="text-center">
                  <Link to="/" className="text-xs text-blue-700 hover:underline">
                    Back to dashboard
                  </Link>
                </div>
              </>
            )}
          </div>
        </Section>
      </div>
    </div>
  );
}

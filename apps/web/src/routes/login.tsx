import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { API_PATHS, OrgSlugSchema } from "@sdlc-ai/shared";
import { LandingPage } from "../../../site/src/LandingPage";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { ApiRequestError, BE_ORIGIN } from "~/lib/api";
import { useAuthMe, useDevLogin } from "~/lib/auth-query";
import { sanitizeReturnTo } from "~/lib/safe-url";

const DEFAULT_FALLBACK_MCP_URL = "https://sdlc.sumrender.in/mcp";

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
  const [mcpUrl, setMcpUrl] = useState<string>(DEFAULT_FALLBACK_MCP_URL);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setMcpUrl(`${window.location.origin}/mcp`);
    }
  }, []);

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

  const devLoginSlot = isDevMode ? (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">Dev Mode Quick Login</span>
        <Badge variant="warning" className="text-[10px]">
          Dev Mode
        </Badge>
      </div>

      <form onSubmit={handleDevSubmit} data-testid="dev-login-form" className="flex flex-col gap-2.5">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="dev-github-login" className="text-xs font-medium">
              GitHub Login
            </Label>
            <Input
              id="dev-github-login"
              data-testid="dev-login-github-input"
              required
              value={githubLogin}
              onChange={(e) => {
                setGithubLogin(e.target.value);
                if (formError) setFormError(null);
                if (devLogin.isError) devLogin.reset();
              }}
              placeholder="alice"
              className="h-8 font-mono text-xs"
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
              onChange={(e) => {
                setOrgSlug(e.target.value.toLowerCase());
                if (formError) setFormError(null);
                if (devLogin.isError) devLogin.reset();
              }}
              placeholder="org-alpha"
              className="h-8 font-mono text-xs"
            />
          </div>
        </div>

        <p className="text-[11px] text-muted-foreground">
          Creates or joins the organization in dev mode and sets an active session cookie.
        </p>

        {(formError || devLogin.isError) && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {formError ?? devLogin.error?.message}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="submit"
            variant="outline"
            size="sm"
            data-testid="dev-login-submit-btn"
            disabled={devLogin.isPending}
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden />
            {devLogin.isPending ? "Signing in…" : "Sign in (Dev Mode)"}
          </Button>
          <a href={returnTo} className="text-xs text-blue-700 hover:underline">
            Back to dashboard
          </a>
        </div>
      </form>
    </div>
  ) : undefined;

  return (
    <LandingPage
      signInUrl={githubLoginUrl}
      githubOAuthEnabled={githubOAuthEnabled}
      isAuthenticated={Boolean(authMe.data && authMe.data.authMode === "required")}
      authenticatedUser={
        authMe.data
          ? { githubLogin: authMe.data.user.githubLogin, activeOrgName: authMe.data.activeOrg.name }
          : null
      }
      dashboardUrl={returnTo}
      mcpUrl={mcpUrl}
      authError={authMe.isError && !isUnauthenticatedRequired ? authMe.error.message : null}
      devLoginSlot={devLoginSlot}
    />
  );
}

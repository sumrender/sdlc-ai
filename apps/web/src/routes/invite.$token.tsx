import { createFileRoute, Link } from "@tanstack/react-router";
import { Building2, CheckCircle2, Github, Loader2, LogOut } from "lucide-react";
import { API_PATHS } from "@sdlc-ai/shared";
import { BrandMark } from "~/components/BrandMark";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { ApiRequestError, BE_ORIGIN } from "~/lib/api";
import { useAuthMe, useLogout } from "~/lib/auth-query";
import { useAcceptInvitation } from "~/lib/org-query";

export const Route = createFileRoute("/invite/$token")({
  component: InviteAcceptPage,
});

function InviteAcceptPage() {
  const { token } = Route.useParams();
  const invitePath = `/invite/${encodeURIComponent(token)}`;
  const authMe = useAuthMe();
  const acceptMutation = useAcceptInvitation();
  const logout = useLogout({ returnTo: invitePath });

  const githubSignInUrl = `${BE_ORIGIN}${API_PATHS.authGithub}?returnTo=${encodeURIComponent(invitePath)}`;
  const authErrorStatus =
    authMe.isError && authMe.error instanceof ApiRequestError ? authMe.error.status : null;
  const isUnauthenticated = authErrorStatus === 401;
  // A signed-in user with 0 org memberships receives 403 from /auth/me, but can still accept an invite.
  const isNoOrganization = authErrorStatus === 403;
  const isUnexpectedError = authMe.isError && !isUnauthenticated && !isNoOrganization;
  const busy = acceptMutation.isPending || logout.isPending;

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="flex w-full max-w-md flex-col gap-4">
        <div className="flex items-center gap-2.5 px-1">
          <BrandMark size="lg" />
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">SDLC-AI</h1>
            <p className="text-xs text-muted-foreground">Organization Invitation</p>
          </div>
        </div>

        <Section title="Accept Organization Invitation">
          {authMe.isPending ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              <span>Checking your session…</span>
            </div>
          ) : isUnauthenticated ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-foreground">
                Sign in with your GitHub account to accept this organization invitation.
              </p>
              <Button asChild>
                <a href={githubSignInUrl} data-testid="invite-github-signin-btn">
                  <Github className="h-4 w-4" aria-hidden />
                  Sign in with GitHub to accept invitation
                </a>
              </Button>
              <Link
                to="/login"
                search={{ returnTo: invitePath }}
                className="text-center text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                Other sign-in options
              </Link>
            </div>
          ) : isUnexpectedError ? (
            <div className="flex flex-col items-start gap-3">
              <p role="alert" className="w-full rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                Could not verify session: {authMe.error.message}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void authMe.refetch()}
                disabled={authMe.isFetching}
              >
                {authMe.isFetching ? "Retrying…" : "Retry"}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-border bg-secondary/30 p-3 text-xs">
                <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                <div>
                  {authMe.data ? (
                    <p className="text-foreground">
                      Signed in as <span className="font-mono font-semibold">@{authMe.data.user.githubLogin}</span>
                      {authMe.data.user.email ? ` (${authMe.data.user.email})` : ""}.
                    </p>
                  ) : (
                    <p className="text-foreground">
                      You are signed in, but do not belong to any organization yet.
                    </p>
                  )}
                  <p className="mt-0.5 text-muted-foreground">
                    Accepting will add you to the invited organization and switch your active session into it.
                  </p>
                </div>
              </div>

              {(acceptMutation.isError || logout.isError) && (
                <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {acceptMutation.error?.message ?? logout.error?.message}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                {authMe.data?.authMode === "dev" ? (
                  <Link
                    to="/login"
                    search={{ returnTo: invitePath }}
                    className="text-xs text-blue-700 hover:underline"
                  >
                    Switch dev user
                  </Link>
                ) : (
                  <div className="flex flex-wrap items-center gap-3">
                    {!isNoOrganization && (
                      <Link to="/" className="text-xs text-muted-foreground hover:text-foreground hover:underline">
                        Back to dashboard
                      </Link>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => logout.mutate()}
                      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
                    >
                      <LogOut className="h-3 w-3" aria-hidden />
                      {logout.isPending ? "Signing out…" : "Sign out / switch account"}
                    </button>
                  </div>
                )}

                <Button
                  type="button"
                  data-testid="accept-invitation-btn"
                  disabled={busy}
                  onClick={() => acceptMutation.mutate(token)}
                >
                  {acceptMutation.isPending ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      Accepting…
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                      Accept Invitation
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

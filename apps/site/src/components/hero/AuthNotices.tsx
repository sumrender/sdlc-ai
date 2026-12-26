import { ArrowRight } from "lucide-react";

export interface AuthNoticesProps {
  authError: string | null;
  /** Null when signed out. */
  authenticatedUser: { githubLogin: string; activeOrgName: string } | null;
  dashboardUrl: string;
}

/** Control-plane error and "signed in as" banners above the hero. */
export function AuthNotices({ authError, authenticatedUser, dashboardUrl }: AuthNoticesProps) {
  return (
    <>
      {authError && (
        <p
          role="alert"
          className="mx-auto mb-6 max-w-2xl rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700"
        >
          Could not reach control-plane API: {authError}
        </p>
      )}

      {authenticatedUser && (
        <div className="mx-auto mb-6 flex max-w-2xl flex-wrap items-center justify-between gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-2.5 text-xs text-emerald-950">
          <p>
            Signed in as <span className="font-mono font-semibold">@{authenticatedUser.githubLogin}</span> in{" "}
            <span className="font-semibold">{authenticatedUser.activeOrgName}</span>.
          </p>
          <a
            href={dashboardUrl}
            className="inline-flex h-7 items-center gap-1 rounded-full bg-emerald-700 px-3 text-xs font-medium text-white transition-colors hover:bg-emerald-800"
          >
            <span>Continue to Dashboard</span>
            <ArrowRight className="h-3 w-3" aria-hidden />
          </a>
        </div>
      )}
    </>
  );
}

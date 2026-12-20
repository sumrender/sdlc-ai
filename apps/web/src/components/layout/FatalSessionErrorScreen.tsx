import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { useApi } from "~/lib/api-context";
import { resetClientSessionCache } from "~/lib/auth-query";
import { authMeQueryKey } from "~/lib/query-keys";

/** Shown when `/auth/me` fails with something other than 401/403: retry or sign out. */
export function FatalSessionErrorScreen({
  errorMessage,
  retrying,
  onRetry,
}: {
  errorMessage: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const handleSignOut = async () => {
    setSigningOut(true);
    setLogoutError(null);
    try {
      await client.logout();
      await resetClientSessionCache(queryClient);
      queryClient.removeQueries({ queryKey: authMeQueryKey });
      void navigate({ to: "/login", replace: true });
    } catch (err) {
      setLogoutError(err instanceof Error ? err.message : "Could not sign out");
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center">
      <p role="alert" className="max-w-md rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        Could not load session: {errorMessage}
      </p>
      {logoutError && (
        <p role="alert" className="max-w-md text-xs text-red-600">
          Sign out failed: {logoutError}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={retrying || signingOut} onClick={onRetry}>
          {retrying ? "Retrying…" : "Retry"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={signingOut} onClick={() => void handleSignOut()}>
          {signingOut ? "Signing out…" : "Sign out"}
        </Button>
      </div>
    </div>
  );
}

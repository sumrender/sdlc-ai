import { useCallback, useState } from "react";
import { useApi } from "./api-context";

export interface GitHubAppInstallRedirect {
  /** Requests an install URL for `orgId` and sends the browser there; `returnTo` is the in-app path GitHub returns to. */
  start: (orgId: string, returnTo: string) => Promise<void>;
  /** True from the click until the request fails (on success the page navigates away). */
  connecting: boolean;
  error: string | null;
}

/** Shared "Install / Configure GitHub App" redirect used by the project form and org settings. */
export function useGitHubAppInstallRedirect(): GitHubAppInstallRedirect {
  const { client } = useApi();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = useCallback(
    async (orgId: string, returnTo: string) => {
      setConnecting(true);
      setError(null);
      try {
        const res = await client.getGitHubAppInstallUrl(orgId, returnTo);
        window.location.assign(res.url);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setConnecting(false);
      }
    },
    [client],
  );

  return { start, connecting, error };
}

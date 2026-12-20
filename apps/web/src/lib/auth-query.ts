import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { AuthMeResponse, DevLoginInput, SwitchOrgInput } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { LAST_PROJECT_STORAGE_KEY, authMeQueryKey } from "./query-keys";
import { sanitizeReturnTo } from "./safe-url";
import { announceSessionChange, getSessionSync } from "./session-sync";

/**
 * Drops every cached query except the session itself. Call after anything
 * that changes the signed-in user or the active organization. By default the
 * user's other tabs are told to do the same (see `useSessionSync`).
 */
export async function resetClientSessionCache(
  queryClient: QueryClient,
  options: {
    /** Set false when reacting to another tab's announcement, to avoid echoing it back. */
    announce?: boolean;
    /** Queries that are not tied to the user or organization and should survive (matched on `queryKey[0]`). */
    keep?: readonly string[];
  } = {},
): Promise<void> {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
  }
  const extraKeep = new Set<unknown>(options.keep ?? []);
  const keep = new Set<unknown>([authMeQueryKey[0], ...extraKeep]);
  // An in-flight session read is cancelled as well: it may carry the previous
  // organization and would otherwise land after the caller sets the new one.
  await queryClient.cancelQueries({ predicate: (query) => !extraKeep.has(query.queryKey[0]) });
  queryClient.removeQueries({
    predicate: (query) => !keep.has(query.queryKey[0]),
  });
  if (options.announce !== false) announceSessionChange();
}

const ORG_SCOPED_PATH = /^\/(?:tasks|e2e-runs|projects|settings\/(?:org|mcp))(?:\/|$)/;

/** Routes that show one organization's resource or form state and should reset when the active organization changes. */
export function isOrgScopedPath(pathname: string): boolean {
  return ORG_SCOPED_PATH.test(pathname);
}

/**
 * Applies a session change made in another tab: re-reads the session, then
 * resets every other query so mounted screens reload under the new context.
 * Returns whether the active organization changed. A 401 from the session
 * read is left for the root route, which redirects to sign-in.
 */
export async function applyRemoteSessionChange(
  queryClient: QueryClient,
): Promise<{ orgChanged: boolean; signedOut: boolean }> {
  const previousOrgId = queryClient.getQueryData<AuthMeResponse>(authMeQueryKey)?.activeOrg.id ?? null;
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
  }
  await queryClient.cancelQueries({ predicate: (query) => query.queryKey[0] !== authMeQueryKey[0] });
  await queryClient.refetchQueries({ queryKey: authMeQueryKey });
  const state = queryClient.getQueryState<AuthMeResponse>(authMeQueryKey);
  const signedOut = state?.status === "error";
  const nextOrgId = signedOut ? null : (state?.data?.activeOrg.id ?? null);
  const orgChanged = previousOrgId !== nextOrgId;
  if (signedOut) {
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== authMeQueryKey[0] });
  } else {
    await queryClient.resetQueries({ predicate: (query) => query.queryKey[0] !== authMeQueryKey[0] });
  }
  return { orgChanged, signedOut };
}

/** Mount once (root route): keeps this tab in step with session changes made in other tabs. */
export function useSessionSync(): void {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  useEffect(() => {
    const sync = getSessionSync();
    if (!sync) return;
    let running = false;
    let queued = false;
    const run = async () => {
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        do {
          queued = false;
          const { orgChanged, signedOut } = await applyRemoteSessionChange(queryClient);
          if (orgChanged && !signedOut && isOrgScopedPath(window.location.pathname)) {
            void navigate({ to: "/" });
          }
        } while (queued);
      } finally {
        running = false;
      }
    };
    return sync.subscribe(() => void run());
  }, [navigate, queryClient]);
}

/** Client-only session & active organization query (`retry: false`). */
export function useAuthMe() {
  const { client } = useApi();
  return useQuery({
    queryKey: authMeQueryKey,
    queryFn: () => client.getAuthMe(),
    enabled: typeof window !== "undefined",
    retry: false,
  });
}

/** Switches the active organization on the session, resets caches, and navigates to `/`. */
export function useSwitchOrg(options?: { navigateTo?: string | null }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: (input: SwitchOrgInput) => client.switchOrg(input),
    onSuccess: async (authMe) => {
      await resetClientSessionCache(queryClient);
      queryClient.setQueryData(authMeQueryKey, authMe);
      if (options?.navigateTo !== null) {
        void navigate({ to: options?.navigateTo ?? "/" });
      }
    },
  });
}

/** Revokes the session cookie, resets caches, and navigates to `/login`. */
export function useLogout(options?: { returnTo?: string }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: () => client.logout(),
    onSuccess: async () => {
      await resetClientSessionCache(queryClient);
      queryClient.removeQueries({ queryKey: authMeQueryKey });
      const returnTo = options?.returnTo ? sanitizeReturnTo(options.returnTo) : undefined;
      void navigate(returnTo ? { to: "/login", search: { returnTo } } : { to: "/login" });
    },
  });
}

/** Dev-mode login as any GitHub login (and optional org slug), resetting caches cleanly. */
export function useDevLogin(options?: { navigateTo?: string | null }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: (input: DevLoginInput) => client.devLogin(input),
    onSuccess: async (authMe) => {
      await resetClientSessionCache(queryClient);
      queryClient.setQueryData(authMeQueryKey, authMe);
      if (options?.navigateTo !== null) {
        void navigate({ href: sanitizeReturnTo(options?.navigateTo ?? "/") });
      }
    },
  });
}

import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { DevLoginInput, SwitchOrgInput } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { LAST_PROJECT_STORAGE_KEY, authMeQueryKey } from "./query-keys";

export async function resetClientSessionCache(queryClient: QueryClient): Promise<void> {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
  }
  await queryClient.cancelQueries();
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== authMeQueryKey[0],
  });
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
export function useLogout() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: () => client.logout(),
    onSuccess: async () => {
      await resetClientSessionCache(queryClient);
      await queryClient.resetQueries({ queryKey: authMeQueryKey });
      void navigate({ to: "/login" });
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
        void navigate({ href: options?.navigateTo ?? "/" });
      }
    },
  });
}

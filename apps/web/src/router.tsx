import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { BE_ORIGIN, createApiClient } from "./lib/api";
import { ApiProvider } from "./lib/api-context";
import { authMeQueryKey } from "./lib/query-keys";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: false } },
  });
  const api = createApiClient({
    origin: BE_ORIGIN,
    // Any 401 (a session that expired mid-use) re-validates the session. If
    // `/auth/me` then answers 401 as well, the root route redirects to /login
    // with a sanitised returnTo. `cancelRefetch: false` collapses a burst of
    // 401s from parallel requests into a single probe.
    onUnauthorized: () => {
      void queryClient.invalidateQueries({ queryKey: authMeQueryKey }, { cancelRefetch: false });
    },
  });

  return createRouter({
    routeTree,
    defaultPreload: "intent",
    scrollRestoration: true,
    context: { queryClient, api },
    Wrap: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <ApiProvider client={api}>{children}</ApiProvider>
      </QueryClientProvider>
    ),
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

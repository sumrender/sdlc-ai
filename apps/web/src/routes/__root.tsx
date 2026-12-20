import { useEffect, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  Scripts,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import type { AuthMeResponse } from "@sdlc-ai/shared";
import { NoOrganizationScreen } from "~/components/NoOrganizationScreen";
import { AppShell } from "~/components/layout/AppShell";
import { FatalSessionErrorScreen } from "~/components/layout/FatalSessionErrorScreen";
import { ApiRequestError, type ApiClient } from "~/lib/api";
import { resetClientSessionCache, useAuthMe, useSessionSync } from "~/lib/auth-query";
import { authMeQueryKey } from "~/lib/query-keys";
import { sanitizeReturnTo } from "~/lib/safe-url";
import "../styles.css";

export interface RouterContext {
  queryClient: QueryClient;
  api: ApiClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "SDLC-AI" },
    ],
    links: [
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Doto:wght@500..800&family=JetBrains+Mono:wght@400;500;600&family=Rethink+Sans:wght@400;500;600;700&display=swap",
      },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
    ],
  }),
  component: RootComponent,
});

function RootComponent() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const navigate = useNavigate();
  const isPublicAuthRoute =
    pathname === "/login" || pathname === "/login/" || pathname.startsWith("/invite/");
  const isStandaloneAuthedRoute =
    pathname === "/oauth/authorize" || pathname === "/oauth/authorize/";

  const queryClient = useQueryClient();
  const authMe = useAuthMe();
  useSessionSync();
  const authErrorStatus =
    authMe.isError && authMe.error instanceof ApiRequestError ? authMe.error.status : null;
  const isUnauthorized = authErrorStatus === 401;
  // A valid session whose user belongs to no organization (left or deleted the last one).
  const isNoOrganization = authErrorStatus === 403;
  const hasStaleSession = isUnauthorized && authMe.data !== undefined;

  // The session is gone (any request that got a 401 re-validates `/auth/me`,
  // see router.tsx). Drop the previous user's cached data and clear the stale
  // session payload without triggering a duplicate `/auth/me` refetch.
  useEffect(() => {
    if (!hasStaleSession) return;
    void resetClientSessionCache(queryClient, { announce: false }).then(() => {
      queryClient
        .getQueryCache()
        .find<AuthMeResponse>({ queryKey: authMeQueryKey })
        ?.setState({ data: undefined, dataUpdatedAt: 0 });
    });
  }, [hasStaleSession, queryClient]);

  useEffect(() => {
    if (isPublicAuthRoute) return;
    if (isUnauthorized) {
      void navigate({
        to: "/login",
        search: { returnTo: sanitizeReturnTo(`${pathname}${searchStr ?? ""}`) },
        replace: true,
      });
    }
  }, [isPublicAuthRoute, isUnauthorized, navigate, pathname, searchStr]);

  if (isPublicAuthRoute) {
    return (
      <RootDocument>
        <div className="min-h-screen bg-background text-foreground">
          <Outlet />
        </div>
      </RootDocument>
    );
  }

  if (authMe.isPending) {
    return (
      <RootDocument>
        <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
          Loading control plane…
        </div>
      </RootDocument>
    );
  }

  if (isUnauthorized) {
    return (
      <RootDocument>
        <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
          Redirecting to sign in…
        </div>
      </RootDocument>
    );
  }

  if (isNoOrganization) {
    return (
      <RootDocument>
        <NoOrganizationScreen reason={authMe.error instanceof Error ? authMe.error.message : "No organization"} />
      </RootDocument>
    );
  }

  if (authMe.isError || !authMe.data) {
    return (
      <RootDocument>
        <FatalSessionErrorScreen
          errorMessage={authMe.error instanceof Error ? authMe.error.message : "Unknown error"}
          retrying={authMe.isFetching}
          onRetry={() => void authMe.refetch()}
        />
      </RootDocument>
    );
  }

  if (isStandaloneAuthedRoute) {
    return (
      <RootDocument>
        <div className="min-h-screen bg-background text-foreground">
          <Outlet />
        </div>
      </RootDocument>
    );
  }

  return (
    <RootDocument>
      <AppShell authMe={authMe.data} />
    </RootDocument>
  );
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

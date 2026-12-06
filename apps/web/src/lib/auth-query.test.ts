import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { AuthMeResponse } from "@sdlc-ai/shared";
import { resetClientSessionCache } from "./auth-query";
import {
  LAST_PROJECT_STORAGE_KEY,
  authMeQueryKey,
  scopedAllTasksQueryKey,
  scopedMcpTokensQueryKey,
  scopedProjectsQueryKey,
} from "./query-keys";

function makeAuthMe(orgId: string, orgSlug: string, orgName: string): AuthMeResponse {
  return {
    user: {
      id: "user-1",
      githubLogin: "alice",
      name: "Alice",
      email: "alice@example.com",
      avatarUrl: null,
    },
    activeOrg: {
      id: orgId,
      slug: orgSlug,
      name: orgName,
      isPersonal: false,
      role: "owner",
      maxConcurrentTasks: 4,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    orgs: [
      {
        id: "org-1",
        slug: "acme",
        name: "Acme",
        isPersonal: true,
        role: "owner",
        maxConcurrentTasks: 4,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "org-2",
        slug: "beta",
        name: "Beta",
        isPersonal: false,
        role: "owner",
        maxConcurrentTasks: 4,
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    ],
    authMode: "required",
    githubOAuthEnabled: true,
    githubAppEnabled: true,
  };
}

describe("resetClientSessionCache", () => {
  it("keeps the ['auth-me'] QueryObserver live while clearing non-auth-me queries and localStorage", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const initialAuthMe = makeAuthMe("org-1", "acme", "Acme");
    const nextAuthMe = makeAuthMe("org-2", "beta", "Beta");

    queryClient.setQueryData(authMeQueryKey, initialAuthMe);
    queryClient.setQueryData(scopedProjectsQueryKey("org-1"), [{ id: "proj-1" }]);
    queryClient.setQueryData(scopedAllTasksQueryKey("org-1"), [{ id: "task-1" }]);
    queryClient.setQueryData(scopedMcpTokensQueryKey("org-1"), { tokens: [] });

    let aborted = false;
    const inFlight = queryClient
      .fetchQuery({
        queryKey: ["in-flight-org-query", "org-1"],
        queryFn: ({ signal }) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      })
      .catch(() => undefined);

    const observer = new QueryObserver<AuthMeResponse>(queryClient, {
      queryKey: authMeQueryKey,
      enabled: false,
    });
    const observedOrgIds: Array<string | undefined> = [];
    const unsubscribe = observer.subscribe((result) => {
      observedOrgIds.push(result.data?.activeOrg.id);
    });

    assert.equal(observer.getCurrentResult().data?.activeOrg.id, "org-1");

    const removedKeys: string[] = [];
    const originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: { localStorage: { removeItem: (key: string) => void } } }).window = {
      localStorage: {
        removeItem: (key: string) => {
          removedKeys.push(key);
        },
      },
    };

    try {
      await resetClientSessionCache(queryClient);
      await inFlight;

      assert.deepEqual(removedKeys, [LAST_PROJECT_STORAGE_KEY]);
      assert.equal(aborted, true);

      assert.equal(queryClient.getQueryData(scopedProjectsQueryKey("org-1")), undefined);
      assert.equal(queryClient.getQueryData(scopedAllTasksQueryKey("org-1")), undefined);
      assert.equal(queryClient.getQueryData(scopedMcpTokensQueryKey("org-1")), undefined);

      const authMeQuery = queryClient.getQueryCache().find({ queryKey: authMeQueryKey });
      assert.ok(authMeQuery, "['auth-me'] query entry must remain in the cache");
      assert.equal(authMeQuery.getObserversCount(), 1, "mounted QueryObserver must remain attached");

      queryClient.setQueryData(authMeQueryKey, nextAuthMe);

      assert.equal(observer.getCurrentResult().data?.activeOrg.id, "org-2");
      assert.deepEqual(observedOrgIds, ["org-2"]);
    } finally {
      unsubscribe();
      queryClient.clear();
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
    }
  });
});

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AuthMeResponse,
  McpOAuthApproveResponse,
  McpOAuthAuthorizeContextResponse,
  McpTokenRole,
} from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { resetClientSessionCache } from "./auth-query";
import { OAUTH_CONTEXT_QUERY_KEY_ROOT, authMeQueryKey, oauthContextQueryKey } from "./query-keys";

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Validates an OAuth authorize request (client, redirect, PKCE) against the API. */
export function useOAuthAuthorizeContext(searchParams: URLSearchParams, enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: oauthContextQueryKey(searchParams.toString()),
    queryFn: () => client.getOAuthAuthorizeContext(searchParams),
    enabled,
    retry: false,
  });
}

/**
 * Switches the session's active organization from the consent screen. Like the
 * sidebar switcher, it drops everything cached for the previous organization
 * (keeping this page's own authorization request) and tells other tabs.
 */
export function useOAuthSwitchOrg(callbacks: {
  /** Runs as soon as the API confirms the switch, before caches are reset. */
  onSwitched: () => void;
  /** Runs after caches are reset and the new session is cached. */
  onSuccess: (updatedMe: AuthMeResponse) => void;
  onError: (message: string) => void;
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (orgId: string) => client.switchOrg({ orgId }),
    onSuccess: async (updatedMe) => {
      callbacks.onSwitched();
      await resetClientSessionCache(queryClient, { keep: [OAUTH_CONTEXT_QUERY_KEY_ROOT] });
      queryClient.setQueryData(authMeQueryKey, updatedMe);
      callbacks.onSuccess(updatedMe);
    },
    onError: (err) => callbacks.onError(toMessage(err)),
  });
}

export interface OAuthApproveRequest {
  context: McpOAuthAuthorizeContextResponse | undefined;
  orgId: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  role: McpTokenRole;
  projectIds: string[] | null;
}

/** Approves the consent and redirects the browser back to the client's callback. */
export function useOAuthApprove(callbacks: { onError: (message: string) => void }) {
  const { client } = useApi();
  return useMutation({
    mutationFn: (req: OAuthApproveRequest): Promise<McpOAuthApproveResponse> => {
      if (!req.context || !req.orgId) {
        throw new Error("Authorization request is incomplete.");
      }
      if (!req.codeChallenge || req.codeChallengeMethod !== "S256") {
        throw new Error("PKCE code_challenge (S256) is required.");
      }
      return client.approveOAuthAuthorize({
        clientId: req.context.clientId,
        redirectUri: req.context.redirectUri,
        codeChallenge: req.codeChallenge,
        codeChallengeMethod: "S256",
        state: req.context.state ?? undefined,
        resource: req.context.resource ?? undefined,
        orgId: req.orgId,
        role: req.role,
        projectIds: req.projectIds,
      });
    },
    onSuccess: (res) => {
      window.location.assign(res.redirectUrl);
    },
    onError: (err) => callbacks.onError(toMessage(err)),
  });
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateMcpTokenInputRaw, CreateMcpTokenResponse } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import {
  mcpOAuthGrantsQueryKey,
  mcpTokensQueryKey,
  scopedMcpOAuthGrantsQueryKey,
  scopedMcpTokensQueryKey,
} from "./query-keys";

export interface McpMutationCallbacks<TData = unknown> {
  onSuccess?: (data: TData) => void;
  onError?: (message: string) => void;
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Static MCP tokens for the active organization (`orgId` only scopes the cache). */
export function useMcpTokens(orgId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: scopedMcpTokensQueryKey(orgId),
    queryFn: () => client.listMcpTokens(),
  });
}

/** OAuth grants for the active organization (`orgId` only scopes the cache). */
export function useMcpOAuthGrants(orgId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: scopedMcpOAuthGrantsQueryKey(orgId),
    queryFn: () => client.listOAuthGrants(),
  });
}

/** Invalidates every cached MCP token list (all org scopes). */
export function useInvalidateMcpTokens(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
  };
}

export function useRevokeMcpToken(callbacks: McpMutationCallbacks = {}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) => client.revokeMcpToken(tokenId),
    onSuccess: (data) => {
      callbacks.onSuccess?.(data);
      void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
    },
    onError: (err) => callbacks.onError?.(toMessage(err)),
  });
}

export function useDeleteMcpToken(callbacks: McpMutationCallbacks = {}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) => client.deleteMcpToken(tokenId),
    onSuccess: (data) => {
      callbacks.onSuccess?.(data);
      void queryClient.invalidateQueries({ queryKey: mcpTokensQueryKey });
    },
    onError: (err) => callbacks.onError?.(toMessage(err)),
  });
}

export function useRevokeOAuthGrant(callbacks: McpMutationCallbacks = {}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (grantId: string) => client.revokeOAuthGrant(grantId),
    onSuccess: (data) => {
      callbacks.onSuccess?.(data);
      void queryClient.invalidateQueries({ queryKey: mcpOAuthGrantsQueryKey });
    },
    onError: (err) => callbacks.onError?.(toMessage(err)),
  });
}

/** Creates a token; the caller invalidates the token list (see `useInvalidateMcpTokens`) once it has shown the raw token. */
export function useCreateMcpToken(callbacks: McpMutationCallbacks<CreateMcpTokenResponse> = {}) {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: CreateMcpTokenInputRaw) => client.createMcpToken(input),
    onSuccess: (res) => callbacks.onSuccess?.(res),
    onError: (err) => callbacks.onError?.(toMessage(err)),
  });
}

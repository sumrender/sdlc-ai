import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
  CreateOrgInvitationInputRaw,
  CreateOrganizationInputRaw,
  UpdateOrgMemberRoleInput,
  UpdateOrganizationInput,
  UpsertSecretInput,
} from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { resetClientSessionCache } from "./auth-query";
import {
  authMeQueryKey,
  githubInstallationReposQueryKey,
  githubInstallationsQueryKey,
  orgDetailQueryKey,
  orgInvitationsQueryKey,
  orgMembersQueryKey,
  orgSecretsQueryKey,
  orgsQueryKey,
  projectSettingsQueryKey,
} from "./query-keys";
import { announceSessionChange } from "./session-sync";

const projectSettingsPrefix = [projectSettingsQueryKey("")[0]] as const;

export function useOrgsQuery(enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: orgsQueryKey,
    queryFn: () => client.listOrgs(),
    enabled,
  });
}

export function useOrgDetail(orgId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: orgDetailQueryKey(orgId ?? ""),
    queryFn: () => client.getOrg(orgId!),
    enabled: Boolean(orgId),
  });
}

export function useCreateOrg(options?: { invalidateAuthMe?: boolean }) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrganizationInputRaw) => client.createOrg(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgsQueryKey });
      if (options?.invalidateAuthMe !== false) {
        void queryClient.invalidateQueries({ queryKey: authMeQueryKey });
      }
      announceSessionChange();
    },
  });
}

export function useUpdateOrg(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateOrganizationInput) => client.updateOrg(orgId, input),
    onSuccess: (detail) => {
      queryClient.setQueryData(orgDetailQueryKey(orgId), detail);
      void queryClient.invalidateQueries({ queryKey: orgsQueryKey });
      void queryClient.invalidateQueries({ queryKey: authMeQueryKey });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefix });
    },
  });
}

export function useDeleteOrg(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => client.deleteOrg(orgId),
    onSuccess: async () => {
      await resetClientSessionCache(queryClient);
      await queryClient.refetchQueries({ queryKey: authMeQueryKey });
      void navigate({ to: "/" });
    },
  });
}

export function useOrgMembers(orgId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: orgMembersQueryKey(orgId ?? ""),
    queryFn: () => client.listOrgMembers(orgId!),
    enabled: Boolean(orgId),
  });
}

export function useUpdateOrgMemberRole(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, input }: { userId: string; input: UpdateOrgMemberRoleInput }) =>
      client.updateOrgMemberRole(orgId, userId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgMembersQueryKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: authMeQueryKey });
    },
  });
}

export function useRemoveOrgMember(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => client.removeOrgMember(orgId, userId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgMembersQueryKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: authMeQueryKey });
    },
  });
}

/**
 * Removes the current user from the organization. Their session no longer
 * has access to it, so every cached query is dropped, the session is re-read
 * (the API falls back to another membership, or reports that none is left)
 * and the app returns to the dashboard.
 */
export function useLeaveOrg(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (currentUserId: string) => client.removeOrgMember(orgId, currentUserId),
    onSuccess: async () => {
      await resetClientSessionCache(queryClient);
      await queryClient.refetchQueries({ queryKey: authMeQueryKey });
      void navigate({ to: "/" });
    },
  });
}

export function useOrgInvitations(orgId: string | undefined, enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: orgInvitationsQueryKey(orgId ?? ""),
    queryFn: () => client.listOrgInvitations(orgId!),
    enabled: Boolean(orgId) && enabled,
  });
}

export function useCreateOrgInvitation(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrgInvitationInputRaw) => client.createOrgInvitation(orgId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgInvitationsQueryKey(orgId) });
    },
  });
}

export function useDeleteOrgInvitation(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (invitationId: string) => client.deleteOrgInvitation(orgId, invitationId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgInvitationsQueryKey(orgId) });
    },
  });
}

export function useAcceptInvitation() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // An invitation can be accepted once. If the follow-up organization switch
  // fails, a retry must not POST accept again (it would be rejected as already
  // used), so remember which organization each token resolved to.
  const acceptedOrgIds = useRef(new Map<string, string>());

  return useMutation({
    mutationFn: async (token: string) => {
      let orgId = acceptedOrgIds.current.get(token);
      if (orgId === undefined) {
        const accepted = await client.acceptInvitation(token);
        orgId = accepted.org.id;
        acceptedOrgIds.current.set(token, orgId);
        // Membership changed even if the switch below fails.
        void queryClient.invalidateQueries({ queryKey: orgsQueryKey });
      }
      const authMe = await client.switchOrg({ orgId });
      return { orgId, authMe };
    },
    onSuccess: async ({ authMe }) => {
      await resetClientSessionCache(queryClient);
      queryClient.setQueryData(authMeQueryKey, authMe);
      void navigate({ to: "/" });
    },
  });
}

export function useOrgSecrets(orgId: string | undefined, enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: orgSecretsQueryKey(orgId ?? ""),
    queryFn: () => client.listOrgSecrets(orgId!),
    enabled: Boolean(orgId) && enabled,
  });
}

export function useUpsertOrgSecret(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, input }: { name: string; input: UpsertSecretInput }) =>
      client.upsertOrgSecret(orgId, name, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgSecretsQueryKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefix });
    },
  });
}

export function useDeleteOrgSecret(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => client.deleteOrgSecret(orgId, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orgSecretsQueryKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefix });
    },
  });
}

export function useGitHubInstallations(orgId: string | undefined, enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: githubInstallationsQueryKey(orgId ?? ""),
    queryFn: () => client.listGitHubInstallations(orgId!),
    enabled: Boolean(orgId) && enabled,
  });
}

export function useGitHubInstallationRepos(
  orgId: string | undefined,
  installationId: string | undefined,
  enabled = true,
) {
  const { client } = useApi();
  return useQuery({
    queryKey: githubInstallationReposQueryKey(orgId ?? "", installationId ?? ""),
    queryFn: () => client.listGitHubInstallationRepos(orgId!, installationId!),
    enabled: Boolean(orgId) && Boolean(installationId) && enabled,
    staleTime: 60_000,
  });
}

export function useDeleteGitHubInstallation(orgId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (installationId: string) => client.deleteGitHubInstallation(orgId, installationId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: githubInstallationsQueryKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefix });
    },
  });
}

import type { McpOAuthGrantDto, McpTokenDto } from "@sdlc-ai/shared";

export type McpCredentialStatus = {
  label: "Active" | "Revoked" | "Expired";
  variant: "success" | "destructive" | "secondary";
};

export function getTokenStatus(token: McpTokenDto): McpCredentialStatus {
  if (token.revokedAt) {
    return { label: "Revoked", variant: "destructive" };
  }
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
    return { label: "Expired", variant: "secondary" };
  }
  return { label: "Active", variant: "success" };
}

export function getGrantStatus(grant: McpOAuthGrantDto): McpCredentialStatus {
  if (grant.revokedAt) {
    return { label: "Revoked", variant: "destructive" };
  }
  if (new Date(grant.refreshTokenExpiresAt).getTime() <= Date.now()) {
    return { label: "Expired", variant: "secondary" };
  }
  return { label: "Active", variant: "success" };
}

# 0008: Multi-Tenancy via PostgreSQL RLS, Envelope Secret Vault, and Tenant Storage Isolation

Date: 2026-12-05
Status: Accepted

## Context

SDLC-AI previously operated as a single-tenant control plane with unauthenticated HTTP routes, a single `project_secrets` table encrypted under one shared key, global project slugs, a single shared EFS mount (`/cache`), and unprefixed S3 artifact keys (`tasks/<taskId>/...`). Moving to a multi-tenant SaaS architecture requires strict defense-in-depth across database queries, secret storage, GitHub integrations, browser sessions, and Fargate worker execution so a bug in any single layer cannot leak data or credentials across Organizations.

## Decision

Adopt a clean-slate **Organization** (`organizations`, `org_id`) tenancy model with five reinforcing isolation boundaries:

1. **PostgreSQL Row-Level Security (`sdlc_app` + `DbScope`)**:
   - Every tenant-owned table (`projects`, `tasks`, `agent_runs`, `agent_run_commands`, `test_runs`, `questions`, `reviews`, `approvals`, `deployments`, `artifacts`, `events`, `task_previews`, `task_sandboxes`, `org_secrets`, `project_secrets`, `org_members`, `org_invitations`, `github_installations`, `mcp_tokens`) carries `org_id` with `ENABLE` and `FORCE ROW LEVEL SECURITY` policies matching `current_setting('app.current_org_id', true)::uuid`.
   - Application handlers never query Drizzle directly: `createDbScope(db)` (`apps/api/src/db/tenant.ts`) exposes `dbScope.forOrg(orgId)` (which executes `SET LOCAL ROLE sdlc_app`, `app.rls_bypass = 'off'`, and `app.current_org_id = orgId` inside a transaction) and `dbScope.system()` (which sets `app.rls_bypass = 'on'` strictly for cross-org auth/OAuth/webhook/worker lookup). In production (`NODE_ENV=production`), failure to assume `sdlc_app` throws immediately.
   - Project `slug` is scoped per Organization (`UNIQUE (org_id, slug)`), allowing distinct Organizations to use identical project slugs (e.g., `shared-slug-app`).

2. **Envelope-Encrypted Secret Vault (`v1:` format + AAD)**:
   - `TenantVault` (`apps/api/src/crypto/vault.ts`) generates a 256-bit DEK per Organization (`organizations.encrypted_dek`, `dek_version`), wrapped via a `KekProvider` (AWS KMS in production, HKDF-derived local KEK in dev).
   - Every secret in `org_secrets` and `project_secrets` is encrypted with AES-256-GCM using `v1:<dekVersion>:<iv>:<tag>:<ciphertext>` and Additional Authenticated Data `v1:<orgId>:<scope>:<secretName>` (`scope` is `"org"` or `"project:<projectId>"`), preventing ciphertext transplantation across tenants, scopes, or secret names.
   - Secret writes acquire `pg_advisory_xact_lock_shared(hashtext('org-dek:' || orgId))` to serialize against DEK rotation without requiring `UPDATE` on `organizations` under `sdlc_app`.
   - Runtime secret resolution merges `org_secrets` with `project_secrets` (project overrides org) inside the control plane; `ALLOW_PLATFORM_LLM_FALLBACK` is disabled by default in production.

3. **GitHub OAuth, GitHub App Anti-Hijack Verification & Browser Security**:
   - GitHub OAuth (`/api/auth/github` -> `/api/auth/github/callback`) upserts the `users` row and a personal Organization inside `upsertUserAndPersonalOrg`, issuing an opaque SHA-256-hashed session token in `sessions`.
   - Session cookies use `__Host-sdlc_session` (`HttpOnly; SameSite=Lax; Secure; Path=/`) when `CONTROL_PLANE_URL` is `https://` (`sessionCookieName` in `apps/api/src/auth/session.ts`).
   - `createCsrfMiddleware` (`apps/api/src/auth/csrf.ts`) rejects cookie-authenticated mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) when `Sec-Fetch-Site` is `same-site` or `cross-site` (preventing subdomain/cross-site CSRF), or when `Origin`/`Referer` fails the `allowedOrigins` check. Bearer-authenticated API/MCP calls bypass cookie CSRF.
   - GitHub App installation callback (`GitHubAppService.completeInstallation` in `apps/api/src/integrations/github-app.ts`) verifies HMAC-signed state (`userId` matches the authenticated session user, who must hold `admin` or `owner` role in `orgId`) AND verifies via GitHub's `GET /user/installations` that the authenticated user actually owns/administers the returned `installation_id` (403 anti-hijack), while `github_installations.installation_id` is globally unique (409 cross-org conflict).
   - Untrusted HTML test reports are served with `CSP: sandbox allow-scripts` and rendered in `<iframe sandbox="allow-scripts">` (no `allow-same-origin`) so report scripts cannot read control-plane cookies or call `/api`.

4. **Per-Org Storage Isolation (EFS Access Points + S3 Key Prefixing)**:
   - `EfsAccessPointManager` (`apps/api/src/execution/efs-access-points.ts`) lazily provisions and caches one Amazon EFS Access Point per Organization (`organizations.efs_access_point_id`), POSIX-chrooting Fargate worker `/cache` mounts into `/orgs/<orgId>` (`Uid: 1000`, `Gid: 1000`, `0750`). Deleting an Organization deletes its EFS Access Point.
   - `TenantArtifactStore.forOrg(store, orgId)` (`apps/api/src/artifacts/store.ts`) enforces that every stored and read Artifact key is prefixed with `orgs/<orgId>/` and rejects cross-org key access.

5. **Scoped Auth Modes & Clean-Slate RBAC**:
   - `AUTH_MODE=required` enforces authentication across all protected routes; `AUTH_MODE=dev` auto-provisions a local `dev` user and `default` Organization (plus `POST /api/auth/dev-login` for local/E2E multi-tenant testing).
   - Organization roles (`owner > admin > member`) gate org settings, secret mutations, invitations, GitHub App linking, MCP admin/unrestricted tokens, and org deletion.

## Consequences

- Cross-tenant database reads or writes are blocked by PostgreSQL RLS even if an application query omits an `org_id` predicate.
- Ciphertext values cannot be copied between Organizations, projects, or secret names without failing AES-GCM authentication tag verification.
- Fargate worker containers cannot traverse into another Organization's EFS `/cache` directory or S3 artifact prefix.
- Local development and E2E tests operate through Vite's same-origin `/api` proxy (`AUTH_MODE=dev`) so `__Host-` / `SameSite=Lax` cookie flows and CSRF protections mirror production.

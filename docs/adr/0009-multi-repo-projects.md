# 0009: Multi-Repo Projects

Date: 2026-12-12
Status: Accepted (decisions). Implementation is phased; only Phase 1 (data model, no behaviour change) exists in code. The full plan and the code review that shaped it are in `docs/MULTI_REPO_PLAN.md`.

## Context

A Project is bound to exactly one GitHub repository: `projects.owner / repo / default_branch / github_installation_id`, one branch, one PR and one merged SHA per Task, one clone at `/workspace`, one git proxy URL, and a run token that authorizes a push by ref name alone. Products that span several repositories (for example `web`, `api`, `infra`) cannot be delivered by one Task.

## Decision

1. **A Project owns several Repositories.** New table `project_repos` (`key`, `owner`, `repo`, `default_branch`, `github_installation_id`, `is_primary`, `position`, `removed_at`). Exactly one primary Repository hosts the Task's GitHub Issue and is the default wherever none is named. Removal is a soft delete so historical Task state keeps its reference. Single-repo Projects keep working with no config change.
2. **One Task can change any subset of the Repositories, with one pull request per changed Repository.** Per-repo Task state lives in `task_repos` (`branch_name`, `base_sha`, `head_sha`, `pull_request_number`, `pull_request_url`, `merged_commit_sha`). `tasks.branch_name` stays as the Task's nominal branch. The legacy `tasks.pull_request_*` and `merged_commit_sha` columns mean "primary repository only" during the transition and are dropped later.
3. **The Repository set is snapshotted on the Task at Start**, next to `configSnapshot` (`tasks.repo_snapshot`: `key, owner, repo, defaultBranch`). Everything downstream reads the snapshot, never the live set, so editing a Project cannot change a running Task. The snapshot is part of the sandbox reuse hash (for more than one repo) and the registry cache signature.
4. **Merge is ordered and resumable, never atomic.** Preflight every PR (open, mergeable) before merging any, then merge in `project_repos.position` order; component `dependsOn` cannot define the order because it is validated per component and several components can share one Repository. A mid-sequence failure stops, marks the Task FAILED with a partial-merge marker derived from `task_repos.merged_commit_sha`, and the only allowed action is Retry, which resumes the remaining PRs. No automatic revert.
5. **Branch rules.** The nominal branch name is used in each Repository where it does not already exist. A name equal to a Repository's default branch, or already existing in a Repository where this Task did not create it, is never used there: that Repository gets a suffixed name. An adopted PR's head branch applies only to the Repository the PR lives in. Strictly identical names everywhere is rejected because it would let a Task push onto a sibling Repository's existing branch.
6. **Pushes are bound to a Repository, not just a branch.** The run token carries `allowedRefs` (repo key to branch) instead of one `allowedBranch`, the git proxy resolves the URL's `owner/repo` to a snapshot Repository and allows a push only to that Repository's entry, and each Repository in the spec gets its own proxy URL. Installation tokens are already repo-scoped (`getInstallationToken(installationId, repoName)`), and `resolveVcsToken(repoKey?)` takes the Repository (no argument means primary).
7. **Config stays V3 and gains only optional fields** (`components[].repo` and a `repo` on commands, processes and local MCP servers; absent means the owning component's Repository, or the primary one). Existing hashes and snapshots are unchanged.
8. **Workspace layout.** Flat (`/workspace`) when the Task's snapshot has one Repository, nested (`/workspace/<key>`) when it has several. One resolver owns the difference; git-backed guards run per Repository and fail closed.
9. **Mixed installations are allowed.** A Repository without an installation uses the project secret `GITHUB_TOKEN`, which must then reach every such Repository; Settings shows per-repo connection status.
10. **Deploy skip rule.** A multi-repo Task skips Deploy Targets whose Repository it did not merge. Single-repo Tasks keep polling every listed target as today.
11. **Repository cap.** The maximum per Project is decided after a Phase 2 measurement of clone time and disk. Until Phase 3 lifts it, a server-side cap (`MAX_REPOS_PER_PROJECT = 1`, enforced in `insertProjectRepo`) holds every Project at one Repository so nobody can create a Project whose extra Repositories the pipeline silently ignores.

## Tenancy

`project_repos` and `task_repos` follow ADR 0008: `org_id`, `UNIQUE (org_id, id)`, composite org foreign keys, `ENABLE` + `FORCE ROW LEVEL SECURITY` with the standard `tenant_isolation` policy, and an explicit `GRANT` to `sdlc_app`. `project_repos` references installations with the PostgreSQL 16 column-list `ON DELETE SET NULL ("github_installation_id")`, as `projects` does. `projects` and `tasks` are `FORCE` RLS and migrations run with no tenant setting, so the migration backfill and the boot-time reconcile set `app.rls_bypass='on'` locally (transaction-scoped); without it they would select zero rows.

## Phase 1 (implemented)

- Migration `0006_project_repos.sql`: both tables, `tasks.repo_snapshot`, backfill of one primary `project_repos` row per Project and one `task_repos` row per Task that has a branch, PR or merged SHA. `head_sha` and `base_sha` start null because `tasks` has no column to backfill them from.
- Idempotent reconcile at API boot (after migrations, under the same advisory lock) fills rows for Projects and Tasks written by older API instances during a rollout, and re-aligns primary-repo rows that drifted from the legacy columns. Legacy columns stay the source of truth for reads.
- Dual-write from every writer of the legacy columns (project create and update, GitHub App auto-link, Task branch / PR / merged-SHA writes, seed).
- `ProjectRuntime` exposes `repos`, `primaryRepo` and `resolveVcsToken(repoKey?)`; call sites that read `runtime.project.owner / repo / defaultBranch` now read `runtime.primaryRepo`.
- The one-repo cap, a read-only Repository list with connection status in Settings.

## Consequences

- Phase 2 (config, protocol, worker), Phase 3 (pipeline, per-repo PRs, ordered merge, dropping the two legacy partial unique indexes before the first non-primary PR can exist, because PR numbers repeat across repositories) and later phases are not started.
- During a rollout, old API instances overlap new ones and know only the legacy columns; the reconcile and the unchanged legacy columns exist for that. Sandboxes keep their launch-time worker for life, so Phase 2 adds a protocol version.
- Merge across Repositories is visible and resumable, not atomic. The OpenCode behaviour at a non-git `/workspace` holding several clones is unverified until a spike; a failed spike forces a different layout.

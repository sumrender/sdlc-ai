# Multi-repo Projects: plan for review

Status: draft v2, revised after an adversarial code review. Nothing here is implemented.

## Goal

A Project can own several GitHub repositories (for example `web`, `api`, `infra`). One Task can change any subset of them, and the pipeline carries all of those changes through planning, development, verification, review, merge and deploy together.

Single-repo Projects must keep working exactly as they do today, with no config edits. Every behaviour change below is conditional on the Task having more than one repo.

## Where the single-repo assumption lives today

| Layer | Assumption | Location |
|---|---|---|
| DB | `projects.owner / repo / default_branch / github_installation_id` | `apps/api/src/db/schema.ts:183` |
| DB | One branch, one PR, one merged SHA per Task; partial unique indexes on `(project_id, pull_request_number)` and `(project_id, branch_name)` | `schema.ts:248`, `:284-289` |
| DB | One head SHA per sandbox; previews keyed by one `branch_name`; E2E runs hold one `ref` and a repo-less `pull_request_number` | `task_sandboxes`, `task_previews`, `e2e_runs` |
| Config | Component `dir`/`paths`, `scope`, `contextFiles` are relative to *the* repo | `packages/shared/src/config.ts:258`, `:605` |
| Config | Command lists that belong to no component: `runtime.globalSetup`, COMMAND_GATE `commands`, `preview.prepare/processes`, `agent.mcpServers[].cwd` | `config.ts:573`, `:311`, `:233`, `:500` |
| Protocol | `RunSpec.repo`, `SandboxBootstrapSpec.repo`, one `gitProxyUrl`, one `commitSha` + flat `changedFiles`; no protocol version | `packages/shared/src/worker-protocol.ts:42`, `:93`, `:96`, `:420`, `:455`, `:470` |
| Worker | One clone at `/workspace`; commands run at repo root or `cmd.cwd`; git-backed guards assume the root is a repo | `packages/worker-agent/src/daemon.ts`, `git.ts`, `stages/common.ts:233`, `:267`, `env-files.ts:65` |
| Tokens | Run token carries `projectId` and one `allowedBranch`, no repo; the proxy authorizes a push on ref name alone | `apps/api/src/execution/run-tokens.ts:34`, `apps/api/src/routes/internal.ts:1064` |
| Tokens | `resolveVcsToken()` mints for `project.repo`, falling back to the project secret `GITHUB_TOKEN` | `apps/api/src/integrations/project-registry.ts:415` |
| Sandbox | Reuse hash and registry cache signature cover one `owner/repo/defaultBranch` | `apps/api/src/execution/sandbox-manager.ts:140`, `project-registry.ts:85` |
| Pipeline | `project.owner/repo/defaultBranch` and `resolveVcsToken()` across `workflow.ts` (45 lines), `preview/service.ts` (13), `e2e/service.ts` (11), `routes/projects.ts` (10), `sandbox-manager.ts` (6), plus `mcp/server.ts`, `deployments.ts`, `routes/app.ts` | reviewer's grep counts |
| Deploy | Every target in the stage gets a row with one shared `commitSha`; polling uses one owner/repo/token | `workflow.ts:2867`, `:2911`, `apps/api/src/pipeline/deployments.ts:40` |
| Checks | One head SHA; appearance grace and `requireAtLeastOne` apply only when the whole list is empty | `apps/api/src/pipeline/github-checks.ts:99` |
| Events/UI | `PR_CREATED` and `MERGED` are single-valued; the web reducer overwrites the Task's PR on each event | `workflow.ts:1207`, `:5658`, `apps/web/src/lib/task-detail.ts:485` |
| Fakes | One `FakeVcsProvider` per project, PRs matched by head branch alone | `apps/api/src/fakes/index.ts:141` |

Two things already help:

- The git proxy URL already carries `owner/repo.git`.
- `getInstallationToken(installationId, repoName)` is already repo-scoped.

One doc discrepancy to fix on the way: `docs/CONTEXT.md` says a Deploy Target has a "watched path prefix". The code has no such field (`config.ts:352-358`) and DEPLOY polls every listed target.

## Proposed model

### 1. Repository becomes a first-class entity

New table `project_repos`: `id, org_id, project_id, key, owner, repo, default_branch, github_installation_id, is_primary, position, removed_at`.

- `key` is a slug unique within the project. Config and the workspace refer to repos by key.
- Exactly one primary repo. It hosts the Task's GitHub Issue and is the default wherever no repo is named.
- `position` is the merge order (see section 5).
- Removal is a soft delete (`removed_at`), so historical Task state keeps its reference. Remove and rename are refused while a non-terminal Task references the repo, or while the saved config references the key.
- Tenancy: `org_id`, `UNIQUE(org_id, id)`, ENABLE + FORCE RLS with the standard policy, explicit `GRANT … TO sdlc_app`, and the PG16 column-list `ON DELETE SET NULL ("github_installation_id")` FK used by `projects` today.
- Repos without an installation use the project secret `GITHUB_TOKEN`. That one token must then reach every such repo; Settings shows per-repo connection status.

### 2. Per-repo Task state, snapshotted

- **Repo snapshot.** At Task Start the repo set (`key, owner, repo, defaultBranch`) is stored on the Task next to `configSnapshot`. Everything downstream reads the snapshot, never the live set. The snapshot is part of the sandbox reuse hash and the registry cache signature.
- **`task_repos`**: `org_id, task_id, project_repo_id, branch_name, base_sha, head_sha, pull_request_number, pull_request_url, merged_commit_sha`. Same tenancy rules as above.
- Rows are created for every snapshot repo at DEVELOPMENT start, because the push token needs a branch per repo before anything is pushed. A repo counts as changed once it has a pushed head; only changed repos get a PR.
- `tasks.branch_name` stays permanently as the Task's nominal branch. `task_repos.branch_name` is the branch actually used in that repo.
- Branch assignment rules, checked in every snapshot repo:
  - The nominal name is used where it does not exist yet.
  - A name equal to that repo's default branch, or already existing in a repo where this Task did not create it, is never used there. That repo gets a suffixed name instead.
  - An adopted PR's head branch applies only to the repo the PR lives in.
- PR and branch uniqueness move to `(project_repo_id, …)` on `task_repos`.
- Legacy `tasks.pull_request_*` and `merged_commit_sha` mean "primary repo only" during the transition. Their two partial unique indexes are dropped in Phase 3, before the first non-primary PR can exist, because PR numbers repeat across repos.
- `head_sha` and `base_sha` start null in the backfill; `tasks` has no column to backfill them from.

### 3. Config stays V3, additive

- `components[].repo` (optional key; absent means primary). `dir`, `paths` and `envFiles` are relative to that repo.
- `CommandSpec`, `ProcessSpec` and local MCP servers gain an optional `repo`. Absent means the owning component's repo, or the primary repo for lists that belong to no component (`globalSetup`, COMMAND_GATE, preview). `cwd` stays relative to that repo.
- Per-repo `scope.globalPaths`, `scope.ignorePaths` and `contextFiles`.
- All new fields are optional with no default. `stableStringify` drops undefined keys (`config.ts:1083`), so existing hashes and snapshots are unchanged.
- Keys are validated against `project_repos` on config save, and repo changes are validated against the config (both directions).

### 4. Workspace layout

- One repo in the Task's snapshot: clone at `/workspace`, as today.
- More than one: clone each at `/workspace/<key>`; the agent runs at `/workspace`.
- Layout follows the Task's snapshot, so adding a repo to a project never changes the layout under a running Task.
- One resolver (`repoDirFor(key)`) owns the difference. Every stage, guard and discovery step runs per repo through it:
  - Clean-worktree check, tracked-file guard, secret scan, changed-file and diff collection run once per repo and fail closed when git exits non-zero. Today they return empty on failure (`common.ts:267-274`, `env-files.ts:65-68`), which would silently pass at a non-git root.
  - Skills and context files are discovered per repo and merged; today both look only directly under the one directory.

### 5. Pipeline semantics

| Stage | Change for multi-repo Tasks |
|---|---|
| PLANNING | Agent sees every repo. |
| DEVELOPMENT | Checks run per affected component in its repo. Secret scan and commit run for all changed repos first; pushes happen only after every repo passes. One PR per changed repo, each linking its siblings. Gate: at least one repo changed and every changed repo has a PR. |
| VERIFY / COMMAND_GATE | Run against the combined workspace at each repo's recorded head SHA. |
| GITHUB_CHECKS | Evaluated per PR, each with its own head SHA, appearance window and `requireAtLeastOne`; the stage passes only when every PR passes. Per-repo SHAs come from `task_repos.head_sha`. |
| AGENT_REVIEW | Diff grouped by repo. Findings gain an optional `repoKey`. |
| HUMAN_REVIEW | One Approval covers all PRs. Merge is described below. |
| DEPLOY | Each target resolves component, then repo, then that repo's merged SHA, owner/repo and token. A target whose repo has no merged SHA in this Task gets no deployment row. Single-repo Tasks keep polling every listed target as today. |

**Push authorization.** The run token replaces `allowedBranch` with `allowedRefs` (repo key to branch). The proxy resolves the URL's `owner/repo` to a snapshot repo and allows a push only to that repo's entry. Each repo entry in the spec gets its own proxy URL.

**Merge is not atomic across repos.**

1. Preflight every PR (open, mergeable) before merging any. This needs a new mergeability method on `VcsProvider`; `VcsPrDetail` has no such field today.
2. Merge in `project_repos.position` order. Component `dependsOn` cannot define the order: it is validated acyclic per component only, several components share a repo, and a repo can have no component.
3. On a mid-sequence failure, stop and mark the Task FAILED with a partial-merge marker derived from `task_repos.merged_commit_sha`.
4. While partially merged, the only allowed action is Retry, which resumes the remaining PRs. Retry with new branch, Reject, and delete-with-close-PR are refused. No automatic revert.

**Events.** `PR_CREATED`, `MERGED` and `AGENT_RUN_COMPLETED` carry `repoKey` and per-repo values from the moment multi-repo PRs can exist.

### 6. Previews and standalone E2E

- Identity becomes the normalized refs map (repo key to ref), stored with a derived key that replaces `branch_name` in dedupe, the advisory lock, and every lookup, stop, extend, promote and logs path.
- Runs and inputs record a trigger repo key. The PR comment and `pull_request_number` belong to that repo.
- Sibling-repo matching applies only to plain branch names: use the same-named branch if it exists, else the default branch. SHAs and `refs/…` (including `refs/pull/N/head`) are never matched across repos.
- Branch existence is checked in the named repo, not the primary.

## Delivery phases

A server-side cap holds every project at one repo until Phase 3 is complete, so no user can create a two-repo project that the pipeline half-ignores.

**Phase 0. Decisions and spike**
- Settle the open decisions below.
- Spike: OpenCode with its root at a directory that is not a git repo. Not verifiable from this repo; see Risks.
- Check the production migration role: `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`.
- ADR 0009. Update `docs/CONTEXT.md`: add **Repository**, redefine **Project** and **Workspace**, correct **Deploy Target**.

**Phase 1. Data model, no behaviour change**
- Migration creates both tables with the tenancy rules in section 1, sets `app.rls_bypass='on'` in its own transaction for the backfill, and issues the grants. `projects` and `tasks` are FORCE RLS and migrations run at boot with no tenant setting, so an unprivileged backfill selects zero rows.
- Idempotent reconcile at boot fills rows for projects and Tasks written by older API instances during a rollout.
- Dual-write from every writer of the legacy columns, including `github-app.ts:568-569`, `:600-601` and `seed.ts`.
- `ProjectRuntime` exposes `repos`, `primaryRepo` and `resolveVcsToken(repoKey)`; all call sites in the table above move onto it. VCS operations are extracted from `workflow.ts` while doing so.
- Task repo snapshot added; sandbox hash and registry signature include it.
- Settings shows the repo list read-only plus per-repo connection status.
- Exit test: existing suite green; backfill verified against a database with FORCE RLS and a non-bypass role.

**Phase 2. Config, protocol and worker**
- Config schema: `repo` on components, commands, processes, MCP servers; per-repo scope and context files; two-way validation.
- Protocol: version field on sandbox ready and heartbeat, included in the reuse hash. `repos[]` with per-repo proxy URL, per-repo results on completion. A Task with more than one repo never reuses a sandbox below the required version. A worker that receives no `repos[]` treats `repo` as a single primary.
- Token `allowedRefs` and the proxy change.
- Worker: multi-clone bootstrap, `repoDirFor`, per-repo guards (fail closed), per-repo sync and worktrees.
- Handoff: multi-repo snapshots live under a new root directory, named by a 40-hex digest of the sorted head SHAs. The current pruner deletes any directory that is not a 40-hex name (`workspace-handoff.ts:102-106`) and older workers keep running it.
- Fakes: `FakeVcsProvider` keyed by owner/repo; fake worker emits per-repo results.
- Exit test: PLANNING run against a two-repo project in fakes mode, plus a proxy test proving a token cannot push its branch to a sibling repo.

**Phase 3. Pipeline, with the minimum surface**
- Branch assignment rules, per-repo commit-then-push, PRs, Reject loop and Retry across repos.
- Drop the two legacy unique indexes; move every reader of `tasks.pull_request_number` and `merged_commit_sha` to `task_repos` (merge precondition, GITHUB_CHECKS PR creation, close-on-delete, import dedupe, worker "no changes" rule, approval panel, GitHub links, MCP `get_task_status`).
- Per-PR checks, grouped review diff, ordered resumable merge with action guards, per-target deploy resolution.
- Event payloads with `repoKey`; task detail PR list; approval panel naming every PR and the merge order; MCP status returning `pullRequests[]`.
- Repo add, remove and reorder in Settings; lift the one-repo cap.
- Exit test: fakes-mode run where one Task changes two repos and reaches STAGING; a forced mid-merge failure and resume; a Task that changes only the non-primary repo; AGENT_REVIEW over two repos.

**Phase 4. Previews, standalone E2E, external triggers**
- Refs-map identity, trigger repo, restricted branch matching.
- Task import from a PR or Issue takes a repo key.
- Preview and E2E MCP tools (`run_ephemeral_e2e`, `start_preview`, `tail_preview_logs`, `promote_preview` and the stop/extend tools) accept refs per repo.

**Phase 5. Remaining surfaces and cleanup**
- Project form, board card, E2E page, diff by repo.
- `register_project` accepts `repos[]`; config-generation and MCP setup prompts learn about repos.
- Drop legacy PR and merged-SHA columns on `tasks`, repo columns on `projects`, and legacy protocol fields. `tasks.branch_name` stays.

Relative size (my estimate, not measured): Phase 1 large, Phase 2 large, Phase 3 very large, Phase 4 medium, Phase 5 small. Phase 3 grew because the minimum UI, MCP and reader migration cannot wait for Phase 5.

## Decisions needed from you

1. **Task scope.** One Task spans several repos with one PR each (proposed), or a Task always targets exactly one repo. The second is far cheaper but does not deliver cross-repo changes.
2. **Workspace layout.** Flat for one repo and nested for several (proposed), or always nested.
3. **Merge policy.** Ordered by repo position, stop on failure, resume only (proposed), or attempt automatic revert.
4. **Config version.** Additive V3 (proposed) or a V4 bump.
5. **Branch naming.** Same name where free, suffixed per repo on collision or default-branch clash (proposed). Strictly identical names everywhere is unsafe: it lets a Task push onto a sibling repo's existing branch.
6. **Mixed installations.** Allowed from the start (proposed). Repos without an installation share the one project `GITHUB_TOKEN`.
7. **Repo cap.** A maximum per project to bound sandbox boot time and disk; the number needs a measurement in Phase 2.
8. **Deploy skip rule.** Multi-repo Tasks skip targets in repos they did not merge (proposed). The alternative is to poll every target at that repo's default-branch head, which reports builds the Task did not cause.

## Risks

- **OpenCode at a non-git root.** OpenCode is not vendored here, so its behaviour at `/workspace` holding several clones is unknown until the Phase 0 spike. A failed spike forces a different layout.
- **Partial merge.** Visible and resumable, not impossible.
- **Version skew.** Sandboxes keep their launch-time worker for life and old API instances overlap new ones during a rollout. The protocol version, reconcile job and separate handoff root exist for this.
- **Migration role.** If the production role is subject to FORCE RLS and cannot set the bypass, the backfill needs a different mechanism. Unknown until checked.
- **Sandbox cost.** Clone time and disk grow with repo count.
- **Phase 3 size.** It is the largest single step and cannot be split without shipping a state where approvals show the wrong PRs.

## Out of scope

- Non-GitHub VCS providers.
- Git submodules or automatic cross-repo dependency version bumps.
- Atomic cross-repo merge.
- Several agents working in parallel per repo within one Task.

## What the review changed

| # | Defect found in v1 | Where it is fixed |
|---|---|---|
| 1 | Push token bound a branch name, not a repo; a Task could push onto a sibling repo's default branch | Section 2 branch rules, section 5 push authorization |
| 2 | Cited a deploy "path-prefix rule" that does not exist | Section 5 DEPLOY, decision 8 |
| 3 | Dual-writing PR numbers collides with the legacy unique index | Section 2, Phase 3 |
| 4 | Backfill returns zero rows under FORCE RLS; no grants; `task_repos` lacked `org_id` | Sections 1 and 2, Phase 1 |
| 5 | Repo set was live while config was snapshotted | Section 2 repo snapshot, section 1 removal rules |
| 6 | "Keep old fields one release" did not handle version skew or the handoff pruner | Phase 2 protocol and handoff |
| 7 | Aggregated checks passed before a repo's CI appeared | Section 5 GITHUB_CHECKS |
| 8 | Component-less commands and silent git guards at a non-git root | Sections 3 and 4 |
| 9 | Other operator actions stayed open during a partial merge | Section 5 merge step 4 |
| 10 | Events and UI lagged two phases behind multi-PR behaviour | Section 5 events, Phase 3 |
| 11 | Preview identity stayed one branch; cross-repo matching of PR refs | Section 6 |
| 12 | Phase 1 let users create ignored repos; exit tests needed later work; fakes and config change unscheduled | One-repo cap, Phases 2 and 3 |
| 13 | Merge order by component dependency is not derivable | Section 5 merge step 2 |
| 14 | Dropping `tasks.branch_name` left the branch with no storage | Section 2, Phase 5 |
| 15 | A secret-scan failure in the second repo left the first already pushed | Section 5 DEVELOPMENT |
| 16 | Call-site count understated; one proxy URL per spec | Assumption table, section 5 |
| 17 | Mixed installations ignored the PAT fallback | Section 1, decision 6 |

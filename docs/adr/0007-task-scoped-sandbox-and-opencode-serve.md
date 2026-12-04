# 0007: Task-scoped sandbox container and `opencode serve` daemon

Date: 2026-12-04
Status: Accepted (supersedes ADR-0004)

## Context

In the initial MVP (ADR-0004), every `AgentRun`, `TestRun`, and `TaskPreview` launched a fresh container and invoked one-shot `opencode run`. Production CloudWatch and S3 run logs on ECS Fargate (`ap-south-1`) showed:

- Every automatic stage transition (`PLANNING` -> `DEVELOPMENT` -> `VERIFY_COMPONENT` -> `AGENT_REVIEW` -> `PREVIEW`) incurs **51–60s of Fargate cold-boot overhead** before clone/setup even starts.
- Each stage repeats repository setup, build preparation, and dev server startup, adding another 15–180s and driving EFS Elastic Throughput data access traffic.
- Parallel `AGENT_REVIEW` reviewers previously ran as separate containers to avoid SQLite lock contention when sharing one OpenCode store across concurrent `opencode run` OS processes.

At the same time, holding containers alive indefinitely across unbounded human waits (`WAITING` on Planner questions, `HUMAN_REVIEW`, `GITHUB_CHECKS`) would incur ~$2.58–$2.80/day per forgotten task on Fargate (`2 vCPU / 4–6 GiB`).

## Decision

Move from 1-container-per-run to **1 container per active Task** (`task_sandboxes`), keeping a warm sandbox alive across `PLANNING`, `DEVELOPMENT`, `VERIFY_COMPONENT`, `COMMAND_GATE`, parallel `AGENT_REVIEW`, and `HUMAN_REVIEW` `PREVIEW`, with an **idle timeout** (default 20 minutes):

1. **Task-scoped sandbox lifecycle (`STARTING -> ACTIVE -> IDLE -> STOPPING -> STOPPED | FAILED`):**
   - When a Task starts (or resumes from a wait after its sandbox timed out), `TaskSandboxManager.ensureSandbox` launches or reuses the Task's single active container.
   - `WorkflowService.advance()` (ADR-0002) remains stateless. When a sandbox stops due to idle timeout or crashes, it saves a `/cache` workspace handoff snapshot if needed; the next `advance()` cold-starts a replacement sandbox from `/cache`.
   - When `activeRuns` drops to zero, the sandbox enters `IDLE`. If no new run or active preview arrives within `TASK_SANDBOX_IDLE_TIMEOUT_SEC` (default `1200`s / 20m), the API sends `SHUTDOWN` (`saveHandoff: true`) and stops the container.
   - Previews (`HUMAN_REVIEW`) run inside the same task container (with `PREVIEW_BRIDGE_PORT=18080` pre-published when `config.preview.enabled` is true) and hold the sandbox `ACTIVE` while running.

2. **Long-lived worker daemon + single `opencode serve` process:**
   - The worker daemon boots once (preflight, sidecars, `/cache` restore or repo clone, `LocalProxy`, `opencode serve`), registers via `POST /internal/sandboxes/:id/ready`, and receives `START_RUN`, `RUN_CONTROL`, and `SHUTDOWN` commands over an outbound SSE stream (`GET /internal/sandboxes/:id/stream`).
   - Each stage / attempt gets a **fresh OpenCode chat session** (`POST /api/session`) so the Reviewer never inherits the Developer's reasoning, while `opencode serve` owns SQLite cleanly with zero lock contention.
   - Parallel `AGENT_REVIEW` reviewers execute concurrently as separate OpenCode sessions inside the same daemon, demultiplexed from a single `GET /api/event` SSE stream by `sessionID -> runId`.

3. **Workspace & secret isolation:**
   - Runtime secrets (`resolvedSecrets`) are never placed in the container environment (`launch-spec.ts`); `.env` files are materialized only inside `withEnvFiles(...)` for mutating/verify/preview stages under an exclusive `/workspace` lock and cleaned up on exit.
   - Read-only stages (`PLANNING` at `defaultBranch`, parallel `AGENT_REVIEW` at `headSha`) execute in clean detached git worktrees (`/tmp/sdlc-plan-*`, `/tmp/sdlc-review-*`) with read-only permissions, completely isolated from `/workspace` build artifacts or untracked files left by `DEVELOPMENT`.
   - Two-tier JWTs: a refreshable sandbox JWT (`sandbox:*`) for daemon lifecycle and shared multi-reviewer proxy calls, plus per-run least-privilege JWTs (`mintRunTokenForStage`) so `PLANNING` and `AGENT_REVIEW` still never obtain `git:push`.

## Consequences

- Automatic stage-to-stage transitions skip the ~55s Fargate boot and repeated dependency/build setup.
- Parallel reviewers share one clean detached worktree and one `opencode serve` process, eliminating SQLite lock failures and duplicate containers.
- ADR-0002's crash/restart-is-resume invariant is preserved; `TASK_SANDBOX_MODE=oneshot` remains available as an instant fallback.

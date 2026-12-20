import type { EventDto, EventType } from "@sdlc-ai/shared";
import { formatDateTime, formatTime } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

const LABEL: Record<EventType, string> = {
  TASK_CREATED: "Task created",
  TASK_STAGE_CHANGED: "Stage changed",
  TASK_STATUS_CHANGED: "Status changed",
  STAGE_ENTERED: "Stage entered",
  STAGE_COMPLETED: "Stage completed",
  STAGE_FAILED: "Stage failed",
  STAGE_REJECTED_TO_DEV: "Rejected to dev",
  AGENT_RUN_STARTED: "Agent Run started",
  AGENT_RUN_COMPLETED: "Agent Run completed",
  AGENT_RUN_FAILED: "Agent Run failed",
  AGENT_PAUSE_REQUESTED: "Pause requested",
  AGENT_RUN_PAUSED: "Agent Run paused",
  AGENT_RUN_RESUMED: "Agent Run resumed",
  AGENT_STEER_REQUESTED: "Steer requested",
  AGENT_RUN_STEERED: "Agent Run steered",
  QUESTION_CREATED: "Question asked",
  QUESTION_ANSWERED: "Question answered",
  CHECKS_STARTED: "Checks started",
  CHECKS_COMPLETED: "Checks completed",
  PR_CREATED: "Pull request opened",
  VERIFY_STARTED: "Verify started",
  VERIFY_COMPLETED: "Verify completed",
  VERIFY_COVERAGE_DECIDED: "Verify coverage decided",
  COMMAND_GATE_STARTED: "Command gate started",
  COMMAND_GATE_COMPLETED: "Command gate completed",
  GITHUB_CHECKS_STARTED: "GitHub checks started",
  GITHUB_CHECKS_UPDATED: "GitHub checks updated",
  GITHUB_CHECKS_COMPLETED: "GitHub checks completed",
  REVIEW_COMPLETED: "Review completed",
  REVIEW_ACCEPTED: "Review accepted",
  REVIEW_REJECTED: "Review dismissed",
  REVIEW_EDITED: "Review edited",
  REVIEW_SENT_BACK: "Review sent back",
  APPROVAL_REQUESTED: "Approval requested",
  APPROVAL_DECIDED: "Approval decided",
  MERGED: "Merged",
  DEPLOYMENT_UPDATED: "Deployment updated",
  TASK_FAILED: "Task failed",
  TASK_RETRIED: "Task retried",
  TASK_DELETED: "Task deleted",
  PR_COMMENT_POSTED: "Verify report posted",
  PREVIEW_STARTED: "Preview started",
  PREVIEW_READY: "Preview ready",
  PREVIEW_STOPPED: "Preview stopped",
  PREVIEW_FAILED: "Preview failed",
  PREVIEW_EXTENDED: "Preview extended",
  PREVIEW_PROMOTED: "Promoted to Main Preview",
  PREVIEW_DEMOTED: "Unpinned from Main Preview",
  SANDBOX_STARTED: "Sandbox started",
  SANDBOX_IDLE: "Sandbox idle",
  SANDBOX_STOPPED: "Sandbox stopped",
  SANDBOX_FAILED: "Sandbox failed",
};

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null);

/** One line of context for an Event, drawn from v3 payload fields. */
function summarize(event: EventDto): string | null {
  const p = event.payload;
  switch (event.type) {
    case "TASK_STAGE_CHANGED":
      return [str(p.fromStageId), str(p.toStageId)].filter(Boolean).join(" → ");
    case "TASK_STATUS_CHANGED":
      return [str(p.from), str(p.to) ?? str(p.status)].filter(Boolean).join(" → ");
    case "STAGE_ENTERED":
    case "STAGE_COMPLETED":
      return str(p.stageId);
    case "STAGE_FAILED":
      return [str(p.stageId), str(p.error)].filter(Boolean).join(" · ");
    case "STAGE_REJECTED_TO_DEV":
      return [str(p.fromStageId), str(p.toStageId)].filter(Boolean).join(" → ");
    case "AGENT_RUN_STARTED":
    case "AGENT_RUN_COMPLETED":
    case "AGENT_RUN_FAILED":
      return [str(p.agent), str(p.reviewerId), str(p.componentId), p.attempt ? `attempt ${str(p.attempt)}` : null]
        .filter(Boolean)
        .join(" · ");
    case "AGENT_PAUSE_REQUESTED":
    case "AGENT_RUN_PAUSED":
    case "AGENT_RUN_RESUMED":
      return str(p.agentRunId)?.slice(0, 8) ?? null;
    case "AGENT_STEER_REQUESTED":
    case "AGENT_RUN_STEERED":
      return str(p.message) ?? str(p.kind) ?? null;
    case "VERIFY_STARTED":
      return str(p.componentId);
    case "VERIFY_COMPLETED":
      return [
        str(p.componentId),
        p.passed !== undefined ? `${str(p.passed) ?? 0} passed, ${str(p.failed) ?? 0} failed` : str(p.status),
      ]
        .filter(Boolean)
        .join(" · ");
    case "VERIFY_COVERAGE_DECIDED":
      return [str(p.componentId), p.covered ? "covered" : "missing", str(p.generatedSpecPath)].filter(Boolean).join(" · ");
    case "COMMAND_GATE_STARTED":
      return str(p.stageId);
    case "COMMAND_GATE_COMPLETED":
      return [str(p.stageId), str(p.status)].filter(Boolean).join(" · ");
    case "GITHUB_CHECKS_STARTED":
      return [str(p.stageId), str(p.headSha)?.slice(0, 7)].filter(Boolean).join(" · ");
    case "GITHUB_CHECKS_UPDATED":
      return [
        str(p.stageId),
        p.passed !== undefined ? `${str(p.passed) ?? 0} passed, ${str(p.failed) ?? 0} failed` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    case "GITHUB_CHECKS_COMPLETED":
      return [str(p.stageId), str(p.status), str(p.error)].filter(Boolean).join(" · ");
    case "REVIEW_COMPLETED":
      return [str(p.reviewerId), str(p.verdict)].filter(Boolean).join(" · ");
    case "REVIEW_ACCEPTED":
    case "REVIEW_REJECTED":
      return [str(p.reviewerId), str(p.decision)].filter(Boolean).join(" · ");
    case "REVIEW_EDITED":
      return [str(p.reviewerId), str(p.verdict)].filter(Boolean).join(" · ");
    case "REVIEW_SENT_BACK":
      return str(p.reviewerId);
    case "APPROVAL_REQUESTED":
      return str(p.stageId);
    case "APPROVAL_DECIDED":
      return str(p.decision);
    case "PR_CREATED":
      return p.number ? `#${str(p.number)}` : null;
    case "PR_COMMENT_POSTED":
      return str(p.url);
    case "MERGED":
      return str(p.sha)?.slice(0, 7) ?? null;
    case "DEPLOYMENT_UPDATED":
      return [str(p.targetId), str(p.componentId), str(p.to)].filter(Boolean).join(" · ");
    case "TASK_FAILED":
      return [str(p.stageId), str(p.error)].filter(Boolean).join(" · ");
    case "TASK_RETRIED":
      return str(p.stageId);
    case "QUESTION_ANSWERED":
      return str(p.answer);
    case "TASK_DELETED":
      return str(p.title);
    case "PREVIEW_STARTED":
      return [str(p.branchName), str(p.ttlMinutes) ? `${str(p.ttlMinutes)}m TTL` : null].filter(Boolean).join(" · ");
    case "PREVIEW_READY":
      return str(p.url);
    case "PREVIEW_STOPPED":
      return str(p.reason);
    case "PREVIEW_FAILED":
      return str(p.error);
    case "PREVIEW_EXTENDED":
      return str(p.expiresAt) ? `until ${formatTime(str(p.expiresAt)!)}` : null;
    case "PREVIEW_PROMOTED":
      return str(p.mainUrl);
    case "PREVIEW_DEMOTED":
      return str(p.reason);
    case "SANDBOX_STARTED":
      return str(p.image);
    case "SANDBOX_STOPPED":
      return str(p.reason);
    case "SANDBOX_FAILED":
      return str(p.error);
    default:
      return null;
  }
}

const TONE: Partial<Record<EventType, string>> = {
  TASK_FAILED: "text-red-600",
  STAGE_FAILED: "text-red-600",
  AGENT_RUN_FAILED: "text-red-600",
  PREVIEW_FAILED: "text-red-600",
  SANDBOX_FAILED: "text-red-600",
  TASK_STAGE_CHANGED: "text-blue-700",
  SANDBOX_STARTED: "text-blue-700",
  SANDBOX_IDLE: "text-muted-foreground",
  SANDBOX_STOPPED: "text-muted-foreground",
  STAGE_COMPLETED: "text-emerald-700",
  MERGED: "text-emerald-700",
  PREVIEW_READY: "text-emerald-700",
  PREVIEW_PROMOTED: "text-emerald-700",
  PREVIEW_STARTED: "text-blue-700",
  PREVIEW_EXTENDED: "text-blue-700",
  PREVIEW_DEMOTED: "text-muted-foreground",
  APPROVAL_DECIDED: "text-amber-700",
  QUESTION_CREATED: "text-amber-700",
  AGENT_PAUSE_REQUESTED: "text-amber-700",
  AGENT_RUN_PAUSED: "text-amber-700",
  AGENT_RUN_RESUMED: "text-blue-700",
  AGENT_STEER_REQUESTED: "text-blue-700",
  AGENT_RUN_STEERED: "text-blue-700",
};

function isSameLocalDay(date: Date, now: Date): boolean {
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

function formatEventTimestamp(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return isSameLocalDay(date, now) ? formatTime(iso) : formatDateTime(iso);
}

/** Every persisted Event for the Task, newest first. */
export function EventTimeline({ events }: { events: readonly EventDto[] }) {
  const ordered = [...events].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (ordered.length === 0) return <p className="text-sm text-muted-foreground">No Events yet.</p>;
  const now = new Date();
  return (
    <ol className="flex max-h-96 flex-col gap-1.5 overflow-auto text-xs">
      {ordered.map((event) => {
        const detail = summarize(event);
        return (
          <li key={event.id} className="flex gap-3">
            <time
              dateTime={event.createdAt}
              title={new Date(event.createdAt).toLocaleString()}
              className="shrink-0 font-mono text-muted-foreground/70"
            >
              {formatEventTimestamp(event.createdAt, now)}
            </time>
            <span className={cn("shrink-0 font-medium", TONE[event.type])}>{LABEL[event.type]}</span>
            {detail && (
              <span className="min-w-0 truncate text-muted-foreground" title={detail}>
                {detail}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

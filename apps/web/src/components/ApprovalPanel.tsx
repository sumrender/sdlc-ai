import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ShieldCheck, Undo2, X } from "lucide-react";
import {
  HumanReviewSchema,
  type ApprovalDto,
  type StageConfig,
  type TaskDetail,
  type TaskStageKind,
} from "@sdlc-ai/shared";
import { Markdown } from "~/components/Markdown";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { useApi } from "~/lib/api-context";
import { tasksQueryKey } from "~/lib/board-query";
import { projectsQueryKey } from "~/lib/settings-query";
import { formatDateTime } from "~/lib/task-detail";
import { setTaskDetail } from "~/lib/task-query";
import { cn } from "~/lib/utils";

export interface ApprovalPanelProps {
  task: Pick<TaskDetail, "id" | "pullRequestNumber" | "stageKind">;
  approval: ApprovalDto;
  stageConfig?: StageConfig;
  /** The Project's default branch, named in the Approve & Merge confirmation. */
  defaultBranch?: string;
}

/**
 * Approve or Request Changes for the pending Approval (works for both PLANNING
 * approvals and HUMAN_REVIEW merge/gate approvals).
 */
export function ApprovalPanel({ task, approval, stageConfig, defaultBranch }: ApprovalPanelProps) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [feedback, setFeedback] = useState("");

  const isPlanning = task.stageKind === "PLANNING";
  const allowMerge = !isPlanning && (stageConfig?.kind === "HUMAN_REVIEW" ? stageConfig.allowMerge : true);

  const rejectInput = HumanReviewSchema.safeParse({ decision: "REJECTED", feedback });

  const decide = useMutation({
    mutationFn: (decision: "APPROVED" | "REJECTED") => {
      if (decision === "APPROVED") {
        return client.decideApproval(task.id, approval.id, { decision: "APPROVED" });
      }
      if (!rejectInput.success) throw new Error("Feedback is required to request changes.");
      return client.decideApproval(task.id, approval.id, rejectInput.data);
    },
    onSuccess: (detail) => {
      setTaskDetail(queryClient, detail);
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(detail.projectId) });
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      setRejecting(false);
      setFeedback("");
    },
  });

  if (approval.status !== "PENDING") return <DecidedApproval approval={approval} stageKind={task.stageKind} />;

  const busy = decide.isPending;
  const pr = task.pullRequestNumber ? `PR #${task.pullRequestNumber}` : "the pull request";
  const branch = defaultBranch ?? "the default branch";

  return (
    <div className="flex flex-col gap-3" data-testid="approval-panel">
      <p className="text-[13px] text-muted-foreground">
        {isPlanning ? (
          <>Approve the plan to start Development, or request changes to revise the plan.</>
        ) : allowMerge ? (
          <>
            Approve &amp; Merge merges {pr} into <span className="font-mono text-foreground">{branch}</span> and advances the pipeline. Request
            Changes sends it back to Development with your feedback.
          </>
        ) : (
          <>Approve to advance the pipeline without merging, or Request Changes to send it back to Development with your feedback.</>
        )}
      </p>

      {!rejecting ? (
        <div className="flex flex-wrap gap-2">
          <Button
            data-testid="approval-approve-btn"
            onClick={() => {
              if (allowMerge) setConfirmApprove(true);
              else decide.mutate("APPROVED");
            }}
            disabled={busy}
          >
            <Check />{" "}
            {busy && decide.variables === "APPROVED"
              ? "Approving…"
              : isPlanning
                ? "Approve Plan"
                : allowMerge
                  ? "Approve & Merge"
                  : "Approve"}
          </Button>
          <Button
            data-testid="approval-reject-btn"
            variant="outline"
            onClick={() => setRejecting(true)}
            disabled={busy}
          >
            <X /> Request Changes
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-2 rounded-md border border-red-500/40 bg-red-500/[0.06] p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (rejectInput.success) decide.mutate("REJECTED");
          }}
        >
          <Label htmlFor="approval-feedback">
            {isPlanning ? "Feedback for the Planner" : "Feedback for the Developer"}{" "}
            <span className="text-muted-foreground">(required)</span>
          </Label>
          <Textarea
            id="approval-feedback"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder={
              isPlanning
                ? "What should the Planner revise before Development starts?"
                : "What must change before this can ship? The Reviews' Findings are attached automatically."
            }
            rows={4}
            autoFocus
            required
            aria-invalid={feedback.length > 0 && !rejectInput.success}
          />
          <div className="flex flex-col gap-2">
            <p className={cn("text-[11px]", rejectInput.success ? "text-muted-foreground" : "text-red-600")}>
              {rejectInput.success
                ? isPlanning
                  ? "Re-runs the Planner with your feedback."
                  : "Sends the Task back to Development."
                : "Write the feedback before submitting."}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setRejecting(false)} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" size="sm" variant="destructive" disabled={!rejectInput.success || busy}>
                <Undo2 /> {busy ? "Submitting…" : "Request Changes"}
              </Button>
            </div>
          </div>
        </form>
      )}

      {decide.error && (
        <p role="alert" className="text-xs text-red-600">
          {decide.error.message}
        </p>
      )}

      <AlertDialog open={confirmApprove} onOpenChange={setConfirmApprove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Approve and merge {pr}?</AlertDialogTitle>
            <AlertDialogDescription>
              The pull request will be merged into {branch}, and the Task will advance to the next stage in the pipeline. Merging cannot be
              undone from here.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => decide.mutate("APPROVED")}>
              Approve &amp; Merge
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** The decision, once made. */
export function DecidedApproval({
  approval,
  stageKind,
  compact = false,
}: {
  approval: ApprovalDto;
  stageKind?: TaskStageKind;
  compact?: boolean;
}) {
  const approved = approval.status === "APPROVED";
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border",
        compact ? "p-2" : "p-3",
        approved ? "border-emerald-200 bg-emerald-50" : "border-red-200 bg-red-50",
      )}
    >
      <div className="flex items-center gap-2">
        <ShieldCheck className={cn("h-4 w-4", approved ? "text-emerald-600" : "text-red-600")} aria-hidden />
        <Badge variant={approved ? "success" : "destructive"}>{approval.status}</Badge>
        <span className="font-mono text-[11px] text-muted-foreground">{approval.stageId}</span>
        {approval.decidedAt && <span className="text-xs text-muted-foreground">{formatDateTime(approval.decidedAt)}</span>}
      </div>
      {approval.feedback && (
        <div className="text-foreground/90">
          <Markdown text={approval.feedback} />
        </div>
      )}
      {!approval.feedback && (
        <p className="text-xs text-muted-foreground">
          {approved
            ? stageKind === "PLANNING"
              ? "Plan approved."
              : "Approved and advanced to the next stage."
            : "Changes requested."}
        </p>
      )}
    </div>
  );
}

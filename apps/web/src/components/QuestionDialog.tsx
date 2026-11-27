import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AnswerQuestionSchema, type BoardTask, type QuestionDto } from "@sdlc-ai/shared";
import { Markdown } from "~/components/Markdown";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { useApi } from "~/lib/api-context";
import { upsertTask } from "~/lib/board-query";
import { taskQueryKey } from "~/lib/task-query";
import { cn } from "~/lib/utils";

export interface QuestionDialogProps {
  task: Pick<BoardTask, "id" | "title">;
  question: QuestionDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function QuestionDialog({ task, question, open, onOpenChange }: QuestionDialogProps) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [freeText, setFreeText] = useState("");
  const options = question.options ?? [];
  const answer = options.length > 0 ? selected : freeText;
  const parsed = AnswerQuestionSchema.safeParse({ answer: answer ?? "" });

  const submit = useMutation({
    mutationFn: () => {
      if (!parsed.success) throw new Error("Answer is required");
      return client.answerQuestion(task.id, question.id, parsed.data);
    },
    onSuccess: (updated) => {
      upsertTask(queryClient, updated);
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(task.id) });
      onOpenChange(false);
    },
  });

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      submit.reset();
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>The Planner has a Question</DialogTitle>
          <DialogDescription>{task.title}</DialogDescription>
        </DialogHeader>

        <Markdown text={question.text} />

        {options.length > 0 ? (
          <div role="radiogroup" aria-label="Options" className="flex flex-col gap-2">
            {options.map((option) => {
              const checked = selected === option;
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  onClick={() => setSelected(option)}
                  className={cn(
                    "rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent",
                    checked && "border-primary bg-accent",
                  )}
                >
                  {option}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor="question-answer">Your answer</Label>
            <Textarea id="question-answer" value={freeText} onChange={(e) => setFreeText(e.target.value)} autoFocus />
          </div>
        )}

        {submit.error && <p className="text-sm text-red-600">{submit.error.message}</p>}

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => submit.mutate()} disabled={!parsed.success || submit.isPending}>
            {submit.isPending ? "Sending…" : "Submit answer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

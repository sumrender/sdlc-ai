import { useRef, useState, type KeyboardEvent } from "react";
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

const OTHER_OPTION = "__OTHER__";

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
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const options = question.options ?? [];
  const isCustom = options.length === 0 || selected === OTHER_OPTION;
  const answer = isCustom ? freeText : selected;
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

  const handleRadioKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const total = options.length + 1;
    const delta = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + total) % total;
    const nextValue = nextIndex < options.length ? options[nextIndex]! : OTHER_OPTION;
    setSelected(nextValue);
    radioRefs.current[nextIndex]?.focus();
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
          <div className="flex flex-col gap-3">
            <div role="radiogroup" aria-label="Options" className="flex flex-col gap-2">
              {options.map((option, index) => {
                const checked = selected === option;
                const tabIndex = checked || (selected === null && index === 0) ? 0 : -1;
                return (
                  <button
                    key={option}
                    ref={(el) => {
                      radioRefs.current[index] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={tabIndex}
                    onClick={() => setSelected(option)}
                    onKeyDown={(e) => handleRadioKeyDown(e, index)}
                    className={cn(
                      "rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent",
                      checked && "border-primary bg-accent",
                    )}
                  >
                    {option}
                  </button>
                );
              })}
              <button
                ref={(el) => {
                  radioRefs.current[options.length] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected === OTHER_OPTION}
                tabIndex={selected === OTHER_OPTION ? 0 : -1}
                onClick={() => setSelected(OTHER_OPTION)}
                onKeyDown={(e) => handleRadioKeyDown(e, options.length)}
                className={cn(
                  "rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent",
                  selected === OTHER_OPTION && "border-primary bg-accent",
                )}
              >
                Other (custom answer)
              </button>
            </div>
            {selected === OTHER_OPTION && (
              <div className="grid gap-2">
                <Label htmlFor="question-custom-answer">Your custom answer</Label>
                <Textarea
                  id="question-custom-answer"
                  value={freeText}
                  onChange={(e) => setFreeText(e.target.value)}
                  placeholder="Write your own answer…"
                />
              </div>
            )}
          </div>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor="question-answer">Your answer</Label>
            <Textarea id="question-answer" value={freeText} onChange={(e) => setFreeText(e.target.value)} autoFocus />
          </div>
        )}

        {submit.error && (
          <p role="alert" className="text-sm text-red-600">
            {submit.error.message}
          </p>
        )}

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

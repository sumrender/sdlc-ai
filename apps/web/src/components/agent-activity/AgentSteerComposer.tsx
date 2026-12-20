import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Send, Sparkles, X } from "lucide-react";
import type { AgentSkillDto, ChatDeliveryMode } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import type { Run } from "~/lib/task-detail";
import { useSteerTaskMutation } from "~/lib/task-query";
import { cn } from "~/lib/utils";

const DELIVERY_MODES: ReadonlyArray<{ id: ChatDeliveryMode; label: string; hint: string }> = [
  { id: "steer", label: "Steer", hint: "Inject mid-turn at next step" },
  { id: "queue", label: "Queue", hint: "Send after current turn finishes" },
  { id: "interrupt", label: "Pause & Steer", hint: "Interrupt immediately and apply" },
];

export interface AgentSteerComposerProps {
  /**
   * When false the composer renders nothing but stays mounted, so a draft,
   * selected skill and delivery mode survive steer becoming temporarily
   * unavailable (e.g. between stages).
   */
  visible: boolean;
  taskId: string;
  availableSkills: readonly AgentSkillDto[];
  liveAgents: ReadonlyArray<Extract<Run, { kind: "agent" }>>;
  effectiveTargetRunId: string;
  onTargetRunChange: (runId: string) => void;
  targetIsPaused: boolean;
  externalError: Error | null;
  formatLabel: (run: Run) => string;
}

/**
 * Interactive steer & `/` skill composer with delivery mode radio group
 * (roving keyboard navigation) and skill autocomplete combobox.
 */
export function AgentSteerComposer({
  visible,
  taskId,
  availableSkills,
  liveAgents,
  effectiveTargetRunId,
  onTargetRunChange,
  targetIsPaused,
  externalError,
  formatLabel,
}: AgentSteerComposerProps) {
  const [steerText, setSteerText] = useState("");
  const [deliveryMode, setDeliveryMode] = useState<ChatDeliveryMode>("steer");
  const [selectedSkill, setSelectedSkill] = useState<AgentSkillDto | null>(null);
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null);
  const [skillHighlightIdx, setSkillHighlightIdx] = useState(0);

  const steerInputRef = useRef<HTMLTextAreaElement>(null);
  const deliveryModeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const skillsListboxId = useId();
  const skillOptionId = (index: number) => `${skillsListboxId}-option-${index}`;

  const steerMutation = useSteerTaskMutation(taskId);

  const slashQuery = useMemo(() => {
    const trimmedStart = steerText.trimStart();
    if (!trimmedStart.startsWith("/")) return null;
    const afterSlash = trimmedStart.slice(1);
    if (/\s/.test(afterSlash)) return null;
    return afterSlash.toLowerCase();
  }, [steerText]);

  const filteredSkills = useMemo(() => {
    if (availableSkills.length === 0) return [];
    const q = slashQuery ?? "";
    if (!q) return availableSkills;
    return availableSkills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [slashQuery, availableSkills]);

  const hasSkills = availableSkills.length > 0;
  const slashMenuActive = slashQuery !== null && dismissedSlashQuery !== slashQuery;
  const autocompleteVisible = hasSkills && (skillMenuOpen || slashMenuActive);

  useEffect(() => {
    setSkillHighlightIdx(0);
  }, [slashQuery, skillMenuOpen]);

  useEffect(() => {
    const el = steerInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [steerText]);

  const selectSkill = (skill: AgentSkillDto) => {
    setSelectedSkill(skill);
    setSkillMenuOpen(false);
    setDismissedSlashQuery(null);
    if (steerText.trimStart().startsWith("/") && !/\s/.test(steerText.trimStart().slice(1))) {
      setSteerText("");
    }
  };

  const handleInputChange = (val: string) => {
    setSteerText(val);
    setDismissedSlashQuery(null);
    if (hasSkills && val.trimStart().startsWith("/") && !/\s/.test(val.trimStart().slice(1))) {
      setSkillMenuOpen(true);
    } else if (skillMenuOpen && !val.startsWith("/")) {
      setSkillMenuOpen(false);
    }
  };

  const triggerSubmitSteer = () => {
    const trimmed = steerText.trim();
    const messageToSend = trimmed || (selectedSkill ? `/${selectedSkill.name}` : "");
    if (!messageToSend || steerMutation.isPending) return;

    steerMutation.mutate(
      {
        message: messageToSend,
        ...(effectiveTargetRunId ? { agentRunId: effectiveTargetRunId } : {}),
        ...(targetIsPaused
          ? {}
          : {
              delivery: deliveryMode,
              ...(deliveryMode === "interrupt" ? { pauseFirst: true } : {}),
            }),
        ...(selectedSkill ? { skill: selectedSkill.name, skillKind: selectedSkill.kind } : {}),
      },
      {
        onSuccess: () => {
          setSteerText("");
          setSelectedSkill(null);
          setSkillMenuOpen(false);
          setDismissedSlashQuery(null);
        },
      },
    );
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (autocompleteVisible && e.key === "Escape") {
      e.preventDefault();
      setSkillMenuOpen(false);
      if (slashQuery !== null) setDismissedSlashQuery(slashQuery);
      return;
    }
    if (autocompleteVisible && filteredSkills.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSkillHighlightIdx((idx) => (idx + 1) % filteredSkills.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSkillHighlightIdx((idx) => (idx - 1 + filteredSkills.length) % filteredSkills.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const picked = filteredSkills[skillHighlightIdx];
        if (picked) {
          e.preventDefault();
          selectSkill(picked);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      triggerSubmitSteer();
    }
  };

  const handleDeliveryModeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const currentIdx = Math.max(
      0,
      DELIVERY_MODES.findIndex((m) => m.id === deliveryMode),
    );
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
    const nextIdx = (currentIdx + delta + DELIVERY_MODES.length) % DELIVERY_MODES.length;
    const nextMode = DELIVERY_MODES[nextIdx];
    if (!nextMode) return;
    setDeliveryMode(nextMode.id);
    deliveryModeRefs.current[nextIdx]?.focus();
  };

  const submitSteer = (e: FormEvent) => {
    e.preventDefault();
    triggerSubmitSteer();
  };

  const submitLabel = steerMutation.isPending
    ? "Sending…"
    : targetIsPaused
      ? "Send Steer & Resume"
      : deliveryMode === "interrupt"
        ? "Pause & Steer"
        : deliveryMode === "queue"
          ? "Queue"
          : "Steer";

  const actionError = steerMutation.error ?? externalError;

  if (!visible) return null;

  return (
    <form
      onSubmit={submitSteer}
      className="relative flex flex-col gap-2 border-t border-border bg-card px-4 py-2.5"
      data-testid="steer-composer"
    >
      {autocompleteVisible && (
        <div
          id={skillsListboxId}
          role="listbox"
          aria-label="Available skills and commands"
          className="absolute bottom-full left-4 right-4 z-20 mb-1 max-h-60 overflow-auto rounded-lg border border-border bg-card p-1 shadow-lg"
        >
          {filteredSkills.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-muted-foreground">
              No skills or commands match “/{slashQuery ?? ""}”.
            </p>
          ) : (
            filteredSkills.map((skill, idx) => (
              <button
                key={`${skill.kind}:${skill.name}`}
                id={skillOptionId(idx)}
                type="button"
                role="option"
                aria-selected={idx === skillHighlightIdx}
                onClick={() => selectSkill(skill)}
                className={cn(
                  "flex w-full items-start justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === skillHighlightIdx ? "bg-secondary text-foreground" : "hover:bg-secondary/60",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-foreground">/{skill.name}</span>
                    <span className="rounded bg-primary/10 px-1 py-0.5 text-[10px] font-medium text-primary">
                      {skill.kind}
                    </span>
                  </div>
                  {skill.description && (
                    <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{skill.description}</p>
                  )}
                </div>
                <span className="shrink-0 text-[10px] text-muted-foreground">{skill.source}</span>
              </button>
            ))
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-label="Browse skills and commands"
            aria-expanded={hasSkills ? autocompleteVisible : undefined}
            disabled={!hasSkills}
            title={hasSkills ? "Browse skills and commands" : "No skills configured in this repository"}
            onClick={() => {
              if (!hasSkills) return;
              const next = !autocompleteVisible;
              setSkillMenuOpen(next);
              setDismissedSlashQuery(next ? null : slashQuery);
            }}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              hasSkills && autocompleteVisible
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-secondary/40 text-muted-foreground hover:text-foreground",
            )}
          >
            <Sparkles className="h-3 w-3" aria-hidden />
            <span>/ Skills</span>
            {hasSkills && (
              <span className="rounded-full bg-secondary px-1 text-[10px]">{availableSkills.length}</span>
            )}
          </button>
          {selectedSkill && (
            <span className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
              <span>/{selectedSkill.name}</span>
              <button
                type="button"
                aria-label={`Remove skill ${selectedSkill.name}`}
                onClick={() => setSelectedSkill(null)}
                className="rounded p-0.5 hover:bg-primary/20"
              >
                <X className="h-2.5 w-2.5" aria-hidden />
              </button>
            </span>
          )}
          {liveAgents.length > 1 && (
            <select
              aria-label="Target agent run"
              value={effectiveTargetRunId}
              onChange={(e) => onTargetRunChange(e.target.value)}
              className="h-6 rounded-md border border-input bg-background px-1.5 text-[11px]"
            >
              {liveAgents.map((r) => (
                <option key={r.run.id} value={r.run.id}>
                  {formatLabel(r)} ({r.run.status.toLowerCase()})
                </option>
              ))}
            </select>
          )}
        </div>

        {!targetIsPaused && (
          <div
            className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5"
            role="radiogroup"
            aria-label="Delivery mode"
            onKeyDown={handleDeliveryModeKeyDown}
          >
            {DELIVERY_MODES.map((m, index) => (
              <button
                key={m.id}
                ref={(el) => {
                  deliveryModeRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={deliveryMode === m.id}
                tabIndex={deliveryMode === m.id ? 0 : -1}
                title={m.hint}
                onClick={() => setDeliveryMode(m.id)}
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                  deliveryMode === m.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-end gap-2">
        <Textarea
          ref={steerInputRef}
          rows={1}
          value={steerText}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleInputKeyDown}
          placeholder="Steer the agent or type / for skills… (Shift+Enter for newline)"
          aria-label="Steering guidance"
          {...(hasSkills
            ? {
                role: "combobox" as const,
                "aria-autocomplete": "list" as const,
                "aria-expanded": autocompleteVisible,
                "aria-controls": autocompleteVisible ? skillsListboxId : undefined,
                "aria-activedescendant":
                  autocompleteVisible && filteredSkills[skillHighlightIdx]
                    ? skillOptionId(skillHighlightIdx)
                    : undefined,
              }
            : {})}
          maxLength={4000}
          disabled={steerMutation.isPending}
          className="min-h-8 max-h-32 flex-1 resize-none overflow-y-auto px-3 py-1.5 text-xs leading-5"
        />
        <Button
          type="submit"
          size="sm"
          disabled={steerMutation.isPending || (steerText.trim().length === 0 && !selectedSkill)}
        >
          <Send className="h-3.5 w-3.5" aria-hidden />
          {submitLabel}
        </Button>
      </div>
      {actionError && (
        <p role="alert" className="text-xs text-red-600">
          {actionError.message}
        </p>
      )}
    </form>
  );
}

import type { ReactNode } from "react";
import { Loader2, Play, RotateCcw, type LucideIcon } from "lucide-react";
import type { PreviewStatus } from "@sdlc-ai/shared";
import { Button, type ButtonProps } from "~/components/ui/button";

export interface PreviewActionButtonProps extends Omit<ButtonProps, "size" | "asChild"> {
  icon: LucideIcon;
  /** Swaps the icon for a spinner while the action is in flight. */
  pending?: boolean;
  children: ReactNode;
}

/**
 * Small icon button for preview controls. Alternating actions in the same slot
 * (Pin / Unpin) all render through this one component so React keeps the DOM
 * button, and with it keyboard focus, when the action flips.
 */
export function PreviewActionButton({ icon: Icon, pending = false, children, ...props }: PreviewActionButtonProps) {
  return (
    <Button size="sm" {...props}>
      {pending ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
      ) : (
        <Icon className="h-3.5 w-3.5" aria-hidden />
      )}
      {children}
    </Button>
  );
}

export function ExtendPreviewButton({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onClick}
      disabled={disabled}
      title="Extend preview lifetime by 30 minutes"
    >
      +30m
    </Button>
  );
}

export interface StartPreviewButtonProps {
  /** Status of the latest preview, if any; decides between Start, Restart, and Retry. */
  status: PreviewStatus | undefined;
  variant: ButtonProps["variant"];
  pending: boolean;
  disabled: boolean;
  onClick: () => void;
}

export function StartPreviewButton({ status, variant, pending, disabled, onClick }: StartPreviewButtonProps) {
  return (
    <PreviewActionButton
      icon={status === "FAILED" || status === "STOPPED" ? RotateCcw : Play}
      pending={pending}
      variant={variant}
      onClick={onClick}
      disabled={disabled}
    >
      {status === "FAILED" ? "Retry Preview" : status === "STOPPED" ? "Restart Preview" : "Start Preview"}
    </PreviewActionButton>
  );
}

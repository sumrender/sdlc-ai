import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

export interface SectionProps {
  id?: string;
  title: string;
  /** Right-aligned controls or a summary badge. */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Removes the inner padding so a full-bleed child (a log pane) can own it. */
  flush?: boolean;
}

/** A titled panel on the Task detail page. */
export function Section({ id, title, aside, children, className, flush }: SectionProps) {
  return (
    <section
      id={id}
      className={cn(
        "scroll-mt-20 flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card",
        className,
      )}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <h2 className="text-[13px] font-medium text-foreground">{title}</h2>
        {aside}
      </header>
      <div className={cn("min-h-0 min-w-0 flex-1", flush ? "" : "p-4")}>{children}</div>
    </section>
  );
}

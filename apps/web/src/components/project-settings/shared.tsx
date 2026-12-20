import type { ReactNode } from "react";
import type { CommandSpec } from "@sdlc-ai/shared";

export function CommandSpecList({ label, specs }: { label: string; specs: readonly CommandSpec[] }) {
  if (specs.length === 0) return null;
  return (
    <div>
      <span className="text-[11px] font-medium text-muted-foreground">{label}:</span>
      <ul className="mt-0.5 flex flex-col gap-0.5">
        {specs.map((spec) => (
          <li key={`${spec.name}:${spec.command}`} className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px]">
            $ {spec.command}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

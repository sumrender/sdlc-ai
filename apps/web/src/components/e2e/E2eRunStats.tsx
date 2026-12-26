import type { ReactNode } from "react";
import type { E2eRunDetailDto } from "@sdlc-ai/shared";
import { formatDateTime } from "~/lib/task-detail";

function StatCard({ label, valueClassName, children }: { label: string; valueClassName: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`mt-1 ${valueClassName}`}>{children}</div>
    </div>
  );
}

export function E2eRunStats({ run }: { run: E2eRunDetailDto }) {
  return (
    <div className="grid gap-4 md:grid-cols-4">
      <StatCard label="Passed" valueClassName="text-2xl font-semibold text-emerald-700">
        {run.passed ?? "—"}
      </StatCard>
      <StatCard label="Failed" valueClassName={`text-2xl font-semibold ${run.failed ? "text-red-700" : ""}`}>
        {run.failed ?? "—"}
      </StatCard>
      <StatCard label="Skipped" valueClassName="text-2xl font-semibold text-muted-foreground">
        {run.skipped ?? "—"}
      </StatCard>
      <StatCard label="Created" valueClassName="text-sm font-medium">
        {formatDateTime(run.createdAt)}
      </StatCard>
    </div>
  );
}

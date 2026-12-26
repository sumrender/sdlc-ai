import { Badge } from "../ui/Badge";

export function E2ePanel() {
  return (
    <div id="wb-panel-e2e" role="tabpanel" aria-labelledby="wb-tab-e2e" className="p-5 sm:p-6">
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-xl border border-border bg-secondary/40 p-4 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-xs font-semibold text-foreground">
              Standalone E2E Stack · pr/189
            </span>
            <Badge variant="success" className="font-mono">
              COMPLETED in 74s
            </Badge>
          </div>
          <div className="mt-3 space-y-1.5 font-mono text-xs text-muted-foreground">
            <div>
              &rsaquo; Sidecars healthy: <span className="font-medium text-foreground">postgres:16</span>,{" "}
              <span className="font-medium text-foreground">redis:7</span>
            </div>
            <div>
              &rsaquo; Managed processes: <span className="font-medium text-foreground">api (:3998)</span>,{" "}
              <span className="font-medium text-foreground">web (:3999)</span>
            </div>
            <div>
              &rsaquo; Suite <span className="font-medium text-foreground">pnpm test:e2e --grep @checkout</span>{" "}
              &rarr; 48 passed, 0 failed
            </div>
            <div>&rsaquo; Artifacts persisted to S3: HTML report, 2 Playwright traces, 1 video</div>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-white/10 bg-console p-4 text-xs text-stone-200">
          <div>
            <p className="font-mono text-[11px] uppercase tracking-wider text-stone-400">Capture Policy</p>
            <div className="mt-2.5 space-y-1 font-mono text-xs">
              <div>
                video: <span className="text-orange-400">&quot;retain-on-failure&quot;</span>
              </div>
              <div>
                trace: <span className="text-orange-400">&quot;on&quot;</span>
              </div>
              <div>
                htmlReport: <span className="text-emerald-400">true</span>
              </div>
            </div>
          </div>
          <div className="mt-4 rounded-lg border border-white/10 bg-white/5 px-3 py-2 font-mono text-[11px] text-stone-300">
            Guaranteed clean teardown on pass, failure, or cancel.
          </div>
        </div>
      </div>
    </div>
  );
}

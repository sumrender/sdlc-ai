export function CorePillarsSection() {
  return (
    <section id="product" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail bp-divider bp-crosshairs px-4 py-14 sm:px-10 sm:py-16">
        <div className="max-w-2xl">
          <h2 className="text-balance text-2xl font-medium tracking-[-0.03em] leading-[1.14] text-foreground sm:text-4xl">
            Four jobs, one isolated sandbox engine.
          </h2>
          <p className="mt-2.5 max-w-[66ch] text-[15px] leading-relaxed text-muted-foreground">
            Every run boots declarative toolchains, sidecar databases, and readiness checks inside an ephemeral container—then tears down without leaving dirty state.
          </p>
        </div>

        <div className="mt-8 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
          <div className="grid divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold tracking-tight text-foreground">
                    1. Autonomous Software Factory
                  </h3>
                  <span className="font-mono text-[11px] text-brand">ProjectConfigV3</span>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Reuses one persistent workspace container across Planning, Development, Verification, and Parallel AI Reviews—preserving build caches and dependency layers without cold starts.
                </p>
              </div>
              <div className="bp-dot-field mt-5 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3.5 py-3 sm:px-4">
                <span className="font-mono text-xs font-medium text-foreground">PLAN &rarr; DEV &rarr; VERIFY &rarr; REVIEW</span>
                <span className="shrink-0 rounded bg-card px-2 py-0.5 font-mono text-[11px] font-medium text-brand shadow-sm">
                  SSE live
                </span>
              </div>
            </div>

            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold tracking-tight text-foreground">
                    2. On-Demand Ephemeral E2E
                  </h3>
                  <span className="font-mono text-[11px] text-brand">Playwright + Sidecars</span>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Spin up Postgres, Redis, and multi-process stacks from any branch or PR, capture configurable video, trace, and HTML reports to S3, and tear down via API, GitHub Actions, or MCP.
                </p>
              </div>
              <div className="mt-5 flex flex-wrap gap-2">
                <span className="rounded-md border border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px] text-foreground">
                  video: retain-on-failure
                </span>
                <span className="rounded-md border border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px] text-foreground">
                  trace: on
                </span>
                <span className="rounded-md border border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px] text-foreground">
                  HTML report
                </span>
              </div>
            </div>
          </div>

          <div className="grid divide-y divide-border border-t border-border md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold tracking-tight text-foreground">
                    3. Branch &amp; Main Live Previews
                  </h3>
                  <span className="font-mono text-[11px] text-brand">HTTPS Ticket Auth</span>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Open live HTTP and WebSocket previews for any feature branch behind signed-ticket cookies, stream secret-redacted logs, or pin to a fixed Main Preview origin for testing OAuth callbacks.
                </p>
              </div>
              <div className="mt-5 flex min-w-0 items-center justify-between gap-2 rounded-xl border border-border bg-secondary/45 px-3.5 py-2.5 font-mono text-xs">
                <span className="shrink-0 text-muted-foreground">promote_preview()</span>
                <span className="min-w-0 truncate font-medium text-foreground">main-app.preview.sdlc...</span>
              </div>
            </div>

            <div className="flex min-w-0 flex-col justify-between p-5 sm:p-6">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold tracking-tight text-foreground">
                    4. Universal Sandbox Runtime
                  </h3>
                  <span className="font-mono text-[11px] text-brand">Docker &amp; ECS Fargate</span>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                  Run any Linux base image with read-only runtime injection and cached mise toolchains—operating identically on local Docker Desktop and AWS ECS Fargate with EFS caches.
                </p>
              </div>
              <div className="mt-5 flex flex-wrap gap-2">
                <span className="rounded-md border border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px] text-foreground">
                  Any Linux base image
                </span>
                <span className="rounded-md border border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px] text-foreground">
                  mise + EFS cache
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

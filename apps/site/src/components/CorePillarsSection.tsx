import { Badge } from "~/components/ui/Badge";
import { CORE_PILLARS } from "~/data/site-content";

export function CorePillarsSection() {
  return (
    <section id="product" className="border-y border-border bg-card py-14 sm:py-16">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          Four jobs, one isolated sandbox engine
        </h2>
        <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-muted-foreground">
          Built around ephemeral containers that boot cleanly, verify real software, and tear down without leaving dirty state behind.
        </p>

        <div className="mt-7 overflow-hidden rounded-lg border border-border bg-border">
          <div className="grid gap-px md:grid-cols-2">
            {CORE_PILLARS.map((pillar) => (
              <div key={pillar.title} className="flex min-w-0 flex-col justify-between bg-card p-5 sm:p-6">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-base font-semibold text-foreground">{pillar.title}</h3>
                    <Badge variant="success">{pillar.badge}</Badge>
                  </div>
                  <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">{pillar.summary}</p>
                </div>

                <div className="mt-4 flex flex-wrap gap-1.5 border-t border-border pt-3.5">
                  {pillar.tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-md bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium text-foreground"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

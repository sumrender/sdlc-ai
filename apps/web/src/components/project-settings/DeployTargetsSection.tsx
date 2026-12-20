import type { DeployProviderKind, ProjectConfigV3 } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";

const PROVIDER_LABEL: Record<DeployProviderKind, string> = {
  "cloudflare-worker": "Cloudflare Worker",
  render: "Render",
  "github-actions": "GitHub Actions",
  "http-health": "HTTP Health",
};

export function DeployTargetsSection({ config }: { config: ProjectConfigV3 }) {
  return (
    <Section title="Deploy Targets" className="lg:col-span-2" aside={<span className="text-xs text-muted-foreground">{config.deployTargets.length} configured</span>}>
      {config.deployTargets.length === 0 ? (
        <p className="text-sm text-muted-foreground">No Deploy Targets configured.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                <th className="pb-2 pr-4 font-semibold">ID</th>
                <th className="pb-2 pr-4 font-semibold">Name</th>
                <th className="pb-2 pr-4 font-semibold">Component</th>
                <th className="pb-2 pr-4 font-semibold">Provider</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {config.deployTargets.map((t) => (
                <tr key={t.id}>
                  <td className="py-2 pr-4 font-mono text-xs font-semibold">{t.id}</td>
                  <td className="py-2 pr-4">{t.name}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{t.componentId}</td>
                  <td className="py-2 pr-4 text-xs">{PROVIDER_LABEL[t.provider]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

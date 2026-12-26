import type { E2eRunDetailDto } from "@sdlc-ai/shared";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";
import { formatDuration } from "~/lib/task-detail";

export function E2eCommandResults({ results }: { results: E2eRunDetailDto["commandResults"] }) {
  return (
    <Section title="Command Results">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-border text-xs text-muted-foreground">
              <th className="py-2 pr-3 font-medium">Component</th>
              <th className="py-2 pr-3 font-medium">Check</th>
              <th className="py-2 pr-3 font-medium">Command</th>
              <th className="py-2 pr-3 font-medium">Exit</th>
              <th className="py-2 pr-3 font-medium">Duration</th>
              <th className="py-2 font-medium">Result</th>
            </tr>
          </thead>
          <tbody>
            {results.map((cmd, i) => (
              <tr key={`${cmd.name}-${i}`} className="border-b border-border/60 last:border-0">
                <td className="py-2 pr-3 font-mono text-xs">{cmd.componentId ?? "—"}</td>
                <td className="py-2 pr-3 text-xs font-medium">{cmd.name}</td>
                <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">{cmd.command}</td>
                <td className="py-2 pr-3 font-mono text-xs">{cmd.exitCode}</td>
                <td className="py-2 pr-3 text-xs text-muted-foreground">{formatDuration(cmd.durationMs)}</td>
                <td className="py-2">
                  <Badge variant={cmd.passed ? "success" : "destructive"}>
                    {cmd.passed ? "PASS" : "FAIL"}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

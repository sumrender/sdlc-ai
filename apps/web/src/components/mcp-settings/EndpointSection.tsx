import { CopyButton } from "~/components/CopyButton";
import { Section } from "~/components/Section";
import { Badge } from "~/components/ui/badge";

export function EndpointSection({ mcpUrl }: { mcpUrl: string }) {
  return (
    <Section
      title="Streamable HTTP Endpoint"
      aside={
        <Badge variant="outline" className="font-mono text-[10px]">
          OAuth 2.1 + PKCE · Bearer Auth
        </Badge>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-secondary/40 px-3 py-2 font-mono text-xs">
          {mcpUrl}
        </code>
        <CopyButton value={mcpUrl} label="Copy URL" />
      </div>
      <p className="mt-2.5 text-xs text-muted-foreground">
        Supports <strong>1-click OAuth 2.1 + PKCE</strong> sign-in (with automatic discovery at{" "}
        <code className="break-all rounded bg-secondary px-1 py-0.5 font-mono">/.well-known/oauth-protected-resource</code>) as
        well as static <code className="rounded bg-secondary px-1 py-0.5 font-mono">sdlc_mcp_...</code> Bearer tokens
        for CI. Encrypted secrets and human-review approvals/merges remain strictly browser-only.
      </p>
    </Section>
  );
}

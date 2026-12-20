import { cn } from "~/lib/utils";

export type McpAuthSnippetMode = "oauth" | "bearer";

const OPTIONS: ReadonlyArray<readonly [McpAuthSnippetMode, string]> = [
  ["oauth", "OAuth (Recommended)"],
  ["bearer", "Static Token"],
];

export function AuthModeToggle({
  mode,
  onChange,
}: {
  mode: McpAuthSnippetMode;
  onChange: (mode: McpAuthSnippetMode) => void;
}) {
  return (
    <div className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5 text-[11px]">
      {OPTIONS.map(([value, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          onClick={() => onChange(value)}
          className={cn(
            "whitespace-nowrap rounded px-2 py-0.5 font-medium transition-colors",
            mode === value ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

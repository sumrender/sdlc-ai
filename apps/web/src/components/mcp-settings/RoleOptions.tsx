import { MCP_ROLE_METADATA, MCP_TOKEN_ROLES, type McpTokenRole } from "@sdlc-ai/shared";
import { cn } from "~/lib/utils";

/** Role picker shared by the MCP token dialog and the OAuth consent screen. */
export function RoleOptions({
  labelId,
  role,
  onChange,
  adminDisabled,
}: {
  /** id of the visible label element naming this group. */
  labelId: string;
  role: McpTokenRole;
  onChange: (role: McpTokenRole) => void;
  /** Org members cannot pick `admin`. */
  adminDisabled: boolean;
}) {
  return (
    <div role="group" aria-labelledby={labelId} className="grid grid-cols-1 gap-2">
      {MCP_TOKEN_ROLES.map((r) => {
        const info = MCP_ROLE_METADATA[r];
        const active = role === r;
        const disabled = r === "admin" && adminDisabled;
        return (
          <button
            key={r}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(r)}
            className={cn(
              "flex flex-col items-start rounded-md border px-3 py-2 text-left transition-colors",
              disabled
                ? "cursor-not-allowed border-border bg-secondary/20 opacity-50"
                : active
                  ? "border-primary bg-primary/5"
                  : "border-border hover:bg-secondary/40",
            )}
          >
            <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
              {info.label}
              {disabled && <span className="text-[10px] font-normal text-muted-foreground">(Requires org admin or owner)</span>}
            </span>
            <span className="mt-0.5 text-[11px] text-muted-foreground">{info.summary}</span>
          </button>
        );
      })}
    </div>
  );
}

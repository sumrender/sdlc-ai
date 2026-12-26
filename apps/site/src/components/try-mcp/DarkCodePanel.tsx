import { Terminal } from "lucide-react";
import { CopyButton } from "../ui/CopyButton";

export function DarkCodePanel({
  label,
  value,
  showTerminalIcon,
}: {
  label: string;
  value: string;
  showTerminalIcon?: boolean;
}) {
  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-white/10 bg-console text-stone-100">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3.5 py-2">
        <span className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-stone-400">
          {showTerminalIcon && <Terminal className="h-3.5 w-3.5 text-orange-400" aria-hidden />}
          {label}
        </span>
        <CopyButton value={value} label="Copy" tone="dark" />
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-stone-100">
        <code>{value}</code>
      </pre>
    </div>
  );
}

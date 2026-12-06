import { ShieldCheck } from "lucide-react";
import { SECURITY_STEPS } from "../data/site-content";

export function McpSecuritySection() {
  return (
    <section id="security" className="mx-auto max-w-6xl px-4 sm:px-6">
      <div className="bp-rail bp-divider bp-crosshairs bg-console px-4 py-14 text-stone-100 sm:px-10 sm:py-16">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="max-w-2xl">
            <h2 className="text-balance text-2xl font-medium tracking-[-0.03em] leading-[1.14] text-white sm:text-4xl">
              Untrusted code runs in sandboxes. Credentials never leave the vault.
            </h2>
          </div>
          <p className="max-w-md text-sm leading-relaxed text-stone-400">
            Containers receive a short-lived HS256 Run JWT tied to one branch—never raw GitHub App keys, LLM keys, or deploy secrets.
          </p>
        </div>

        <div className="mt-9 grid gap-px overflow-hidden rounded-2xl border border-white/10 bg-white/10 lg:grid-cols-4">
          {SECURITY_STEPS.map((item) => (
            <div key={item.step} className="flex flex-col justify-between bg-[#161514] p-5">
              <div>
                <div className="font-mono text-[11px] font-medium text-orange-400">{item.step}</div>
                <h3 className="mt-2 text-sm font-semibold text-white">{item.title}</h3>
                <p className="mt-2 text-xs leading-relaxed text-stone-400">{item.detail}</p>
              </div>
              <div className="mt-5 flex items-center gap-1.5 border-t border-white/10 pt-3 font-mono text-[11px] text-stone-300">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
                <span>{item.artifact}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

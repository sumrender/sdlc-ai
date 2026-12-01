import { redactSecrets, resolveEnvTemplate } from "@sdlc-ai/shared";

export function resolveConfigString(
  config: Record<string, string>,
  key: string,
  secrets: Record<string, string>,
  fallbackSecretNames: readonly string[] = [],
): string | null {
  const raw = config[key]?.trim();
  if (raw && raw.length > 0) {
    return resolveEnvTemplate(raw, secrets, { throwOnMissing: true });
  }
  for (const name of fallbackSecretNames) {
    const val = secrets[name]?.trim();
    if (val && val.length > 0) return val;
  }
  return null;
}

export function matchesCommitSha(candidate: string | undefined | null, targetSha: string): boolean {
  const c = candidate?.trim().toLowerCase();
  const t = targetSha.trim().toLowerCase();
  if (!c || !t || c.length < 7 || t.length < 7) return false;
  return c === t || c.startsWith(t) || t.startsWith(c);
}

export function safeSecretError(err: unknown, secrets: Record<string, string>): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redactSecrets(msg, Object.values(secrets));
}

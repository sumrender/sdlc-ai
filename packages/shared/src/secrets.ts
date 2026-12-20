import { z } from "zod";

export const SecretNameSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,63}$/,
    "Secret name must start with a letter or _ and contain only letters, digits, or _",
  );
export type SecretName = z.infer<typeof SecretNameSchema>;

const iso = z.string();

export const SecretMetaSchema = z.object({
  name: z.string(),
  hint: z.string(),
  updatedAt: iso,
});
export type SecretMeta = z.infer<typeof SecretMetaSchema>;

export const SecretsWriteMapSchema = z.record(SecretNameSchema, z.string());
export type SecretsWriteMap = z.infer<typeof SecretsWriteMapSchema>;

const SECRET_TEMPLATE_GLOBAL_RE = /\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;
const SECRET_TEMPLATE_TEST_RE = /\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/;

export type SecretLookup = Record<string, string | undefined> | ((name: string) => string | undefined);

function toLookupFn(lookup: SecretLookup): (name: string) => string | undefined {
  return typeof lookup === "function" ? lookup : (name) => lookup[name];
}

function collectTemplateRefs(value: unknown, out: Set<string>, seen: WeakSet<object>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(SECRET_TEMPLATE_GLOBAL_RE)) {
      if (match[1]) out.add(match[1]);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectTemplateRefs(item, out, seen);
    return;
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    collectTemplateRefs(entry, out, seen);
  }
}

function collectBareApiKeySecret(entry: unknown, out: Set<string>): void {
  if (entry && typeof entry === "object" && "apiKeySecret" in entry) {
    const apiKeySecret = (entry as { apiKeySecret?: unknown }).apiKeySecret;
    if (typeof apiKeySecret === "string") {
      const raw = apiKeySecret.trim();
      if (raw.length > 0 && !SECRET_TEMPLATE_TEST_RE.test(raw)) {
        out.add(raw);
      }
    }
  }
}

/**
 * Walks an entire ProjectConfigV3 (or arbitrary nested config value) and returns
 * all unique secret names referenced via `${{ secrets.NAME }}` templates,
 * `agent.providers[*].apiKeySecret`, or `agent.mcpServers[*].apiKeySecret`.
 */
export function extractSecretRefs(value: unknown): string[] {
  const out = new Set<string>();
  collectTemplateRefs(value, out, new WeakSet<object>());
  if (value !== null && typeof value === "object") {
    const maybeConfig = value as {
      agent?: {
        providers?: Record<string, { apiKeySecret?: unknown }>;
        mcpServers?: ReadonlyArray<{ apiKeySecret?: unknown }>;
      };
    };
    const providers = maybeConfig.agent?.providers;
    if (providers && typeof providers === "object") {
      for (const provider of Object.values(providers)) {
        collectBareApiKeySecret(provider, out);
      }
    }
    const mcpServers = maybeConfig.agent?.mcpServers;
    if (Array.isArray(mcpServers)) {
      for (const server of mcpServers) {
        collectBareApiKeySecret(server, out);
      }
    }
  }
  return [...out];
}

export interface ResolveSecretsResult {
  resolved: Record<string, string>;
  missing: string[];
  secrets: string[];
}

/**
 * Resolves `${{ secrets.NAME }}` placeholders inside a single template string.
 * Throws listing any missing secret names unless `throwOnMissing` is false.
 */
export function resolveEnvTemplate(
  template: string,
  lookup: SecretLookup,
  options?: { throwOnMissing?: boolean },
): string {
  const get = toLookupFn(lookup);
  const missing: string[] = [];
  const replaced = template.replace(SECRET_TEMPLATE_GLOBAL_RE, (_full, name: string) => {
    const found = get(name);
    if (found === undefined || found === "") {
      missing.push(name);
      return _full;
    }
    return found;
  });
  if (missing.length > 0 && options?.throwOnMissing !== false) {
    throw new Error(`Missing required secrets: ${[...new Set(missing)].join(", ")}`);
  }
  return replaced;
}

/**
 * Resolves `${{ secrets.NAME }}` templates across an env record without throwing,
 * returning resolved values, missing secret names, and resolved secret values for redaction.
 */
export function resolveSecretRefs(
  env: Record<string, string> | undefined | null,
  lookup: SecretLookup,
): ResolveSecretsResult {
  const get = toLookupFn(lookup);
  const resolved: Record<string, string> = {};
  const missing = new Set<string>();
  const secrets = new Set<string>();

  for (const [key, rawValue] of Object.entries(env ?? {})) {
    let entryMissing = false;
    const value = rawValue.replace(SECRET_TEMPLATE_GLOBAL_RE, (_full, name: string) => {
      const found = get(name);
      if (found === undefined || found === "") {
        missing.add(name);
        entryMissing = true;
        return _full;
      }
      secrets.add(found);
      return found;
    });
    if (!entryMissing) {
      resolved[key] = value;
    }
  }

  return {
    resolved,
    missing: [...missing],
    secrets: [...secrets],
  };
}

/** resolveSecretRefs that throws if any referenced secret is missing. */
export function resolveSecretRefsOrThrow(
  env: Record<string, string> | undefined | null,
  lookup: SecretLookup,
): { resolved: Record<string, string>; secrets: string[] } {
  const { resolved, missing, secrets } = resolveSecretRefs(env, lookup);
  if (missing.length > 0) {
    throw new Error(`Missing required secrets: ${missing.join(", ")}`);
  }
  return { resolved, secrets };
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeUtf8Base64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_CHARS[(triplet >>> 18) & 0x3f] ?? "";
    out += BASE64_CHARS[(triplet >>> 12) & 0x3f] ?? "";
    out += b1 !== undefined ? (BASE64_CHARS[(triplet >>> 6) & 0x3f] ?? "") : "=";
    out += b2 !== undefined ? (BASE64_CHARS[triplet & 0x3f] ?? "") : "=";
  }
  return out;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace every secret value (plus URL-encoded and Basic-Auth / base64
 * encodings) with `<REDACTED>` in a single longest-first pass.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (text.length === 0 || secrets.length === 0) return text;
  const candidates = new Set<string>();
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    candidates.add(secret);
    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded !== secret) {
      candidates.add(urlEncoded);
    }
    if (secret.length >= 4) {
      candidates.add(encodeUtf8Base64(secret));
    }
    candidates.add(encodeUtf8Base64(`x-access-token:${secret}`));
    candidates.add(encodeUtf8Base64(`:${secret}`));
  }
  const ordered = [...candidates].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return text;
  const pattern = new RegExp(ordered.map(escapeRegexLiteral).join("|"), "g");
  return text.replace(pattern, () => "<REDACTED>");
}

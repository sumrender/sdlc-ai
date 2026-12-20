/**
 * Same-origin path sanitising shared across the marketing site, web app, and API.
 *
 * Browsers treat `\` like `/` and strip TAB/CR/LF while parsing URLs, so
 * `/\evil.com` and `/<TAB>/evil.com` both navigate to `//evil.com`. A
 * prefix-only check is therefore not enough: reject the dangerous characters
 * anywhere, then resolve against the current origin and confirm the result
 * stays on it.
 */

const FALLBACK_ORIGIN = "http://localhost";
/** C0 controls, DEL and C1 controls. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const BACKSLASH = /\\/;
const ANY_WHITESPACE = /\s/;

export interface SameOriginPathOptions {
  /** Origin to resolve against. Defaults to `globalThis.location.origin` in the browser. */
  origin?: string;
  /**
   * Allow literal spaces inside the path (they are percent-encoded in the
   * result). Control characters, tabs and line breaks are always rejected.
   */
  allowSpaces?: boolean;
}

function currentOrigin(explicit: string | undefined): string {
  if (explicit) return explicit;
  const loc = (globalThis as { location?: { origin?: unknown } }).location;
  if (typeof loc?.origin === "string" && loc.origin.length > 0 && loc.origin !== "null") {
    return loc.origin;
  }
  return FALLBACK_ORIGIN;
}

/**
 * Returns the normalised `pathname + search + hash` when `raw` is a
 * root-relative path that resolves to the current origin, otherwise `null`.
 */
export function safeSameOriginPath(raw: unknown, options: SameOriginPathOptions = {}): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (CONTROL_CHARS.test(raw) || BACKSLASH.test(raw)) return null;
  if (options.allowSpaces ? ANY_WHITESPACE.test(raw.replace(/ /g, "")) : ANY_WHITESPACE.test(raw)) return null;
  // Root-relative only: this also rules out every scheme (`javascript:`, `https:`, …).
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;

  let base: URL;
  let resolved: URL;
  try {
    base = new URL(currentOrigin(options.origin));
    resolved = new URL(raw, base);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin) return null;
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;

  const path = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  // Dot-segment normalisation must not be able to produce a protocol-relative path.
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  return path;
}

/** Sanitises a post-login `returnTo`: a safe same-origin path, or `/`. */
export function sanitizeReturnTo(raw: unknown, origin?: string): string {
  return safeSameOriginPath(raw, { origin }) ?? "/";
}

import { LAST_PROJECT_STORAGE_KEY } from "./query-keys";

/** Remembers `slug` as the most recently opened project (no-op during SSR). */
export function rememberLastProject(slug: string): void {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, slug);
  }
}

/** Returns the most recently opened project slug, or null (always null during SSR). */
export function readLastProject(): string | null {
  return typeof window !== "undefined" ? window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) : null;
}

/** Forgets the remembered project; with `slug`, only when it is the one remembered (no-op during SSR). */
export function forgetLastProject(slug?: string): void {
  if (typeof window === "undefined") return;
  if (slug !== undefined && window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) !== slug) return;
  window.localStorage.removeItem(LAST_PROJECT_STORAGE_KEY);
}

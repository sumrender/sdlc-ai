import type { ResolvedPreviewTarget } from "./proxy.js";

const SLUG_CACHE_TTL_MS = 2_000;
/** Misses are cached briefly so repeated lookups of an unknown host do not each hit the database. */
const NEGATIVE_SLUG_CACHE_TTL_MS = 5_000;

export interface PreviewHostCacheEntry {
  target: ResolvedPreviewTarget | null;
  expiresAtMs: number;
}

/** Bounded, short-lived cache of preview host resolutions. */
export class PreviewHostCache {
  private readonly entries = new Map<string, PreviewHostCacheEntry>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): PreviewHostCacheEntry | undefined {
    return this.entries.get(key);
  }

  /**
   * Stores a host resolution while keeping the cache bounded: expired entries are purged first and,
   * if it is still full, the oldest entries are evicted (the Map iterates in insertion order).
   */
  set(key: string, target: ResolvedPreviewTarget | null, nowMs: number): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      for (const [k, entry] of this.entries) {
        if (entry.expiresAtMs <= nowMs) this.entries.delete(k);
      }
      for (const k of this.entries.keys()) {
        if (this.entries.size < this.maxEntries) break;
        this.entries.delete(k);
      }
    }
    const ttlMs = target ? SLUG_CACHE_TTL_MS : NEGATIVE_SLUG_CACHE_TTL_MS;
    this.entries.set(key, { target, expiresAtMs: nowMs + ttlMs });
  }

  invalidate(...keys: Array<string | null | undefined>): void {
    for (const key of keys) {
      if (key) {
        this.entries.delete(key.trim().toLowerCase());
      }
    }
  }
}

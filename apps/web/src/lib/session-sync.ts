/**
 * Cross-tab session sync. The active organization lives on the server-side
 * session, which every tab shares, so when one tab switches organization,
 * leaves one, or signs out, the others are showing data for a context that no
 * longer applies. Tabs announce the change here; listeners drop their caches
 * and re-read the session.
 *
 * BroadcastChannel is used when available, with a `storage`-event fallback.
 * Neither transport delivers a message to the tab that sent it.
 */

const CHANNEL_NAME = "sdlc:session";
const STORAGE_KEY = "sdlc:session-change";

/** The subset of BroadcastChannel this module relies on; injectable for tests. */
export interface SessionChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export interface SessionStorageLike {
  setItem(key: string, value: string): void;
}

export interface StorageEventTargetLike {
  addEventListener(type: "storage", listener: (event: { key: string | null; newValue: string | null }) => void): void;
  removeEventListener(type: "storage", listener: (event: { key: string | null; newValue: string | null }) => void): void;
}

export interface SessionSyncTransport {
  channel: SessionChannelLike | null;
  storage: SessionStorageLike | null;
  storageEvents: StorageEventTargetLike | null;
}

const SESSION_CHANGED = "session-changed";

function isSessionChangedMessage(data: unknown): boolean {
  return typeof data === "object" && data !== null && "type" in data && data.type === SESSION_CHANGED;
}

export function createSessionSync(transport: SessionSyncTransport) {
  return {
    /** Tells every other tab that the session's user or active organization changed. */
    announce(): void {
      try {
        if (transport.channel) {
          transport.channel.postMessage({ type: SESSION_CHANGED });
          return;
        }
        // The value only has to differ from the previous one for `storage` to fire.
        transport.storage?.setItem(STORAGE_KEY, `${Date.now()}:${Math.random().toString(36).slice(2)}`);
      } catch {
        // Private-mode storage or a closed channel: sync is best-effort.
      }
    },
    /** Subscribes to announcements from other tabs. Returns an unsubscribe function. */
    subscribe(listener: () => void): () => void {
      if (transport.channel) {
        const channel = transport.channel;
        const onMessage = (event: { data: unknown }) => {
          if (isSessionChangedMessage(event.data)) listener();
        };
        channel.addEventListener("message", onMessage);
        return () => channel.removeEventListener("message", onMessage);
      }
      if (transport.storageEvents) {
        const target = transport.storageEvents;
        const onStorage = (event: { key: string | null; newValue: string | null }) => {
          if (event.key === STORAGE_KEY && event.newValue !== null) listener();
        };
        target.addEventListener("storage", onStorage);
        return () => target.removeEventListener("storage", onStorage);
      }
      return () => {};
    },
  };
}

export type SessionSync = ReturnType<typeof createSessionSync>;

let browserSync: SessionSync | null = null;

/**
 * The per-tab singleton. One BroadcastChannel object is shared by sending and
 * receiving on purpose: a second channel object in the same tab would receive
 * this tab's own announcements.
 */
export function getSessionSync(): SessionSync | null {
  // Browser documents only: Node also has a global BroadcastChannel, and an
  // open channel there would keep the process (SSR, unit tests) alive.
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  if (!browserSync) {
    let channel: SessionChannelLike | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(CHANNEL_NAME);
      } catch {
        channel = null;
      }
    }
    let storage: SessionStorageLike | null = null;
    try {
      storage = window.localStorage;
    } catch {
      storage = null;
    }
    browserSync = createSessionSync({ channel, storage, storageEvents: window });
  }
  return browserSync;
}

/** Tells the user's other tabs that the session (user or active organization) changed. */
export function announceSessionChange(): void {
  getSessionSync()?.announce();
}

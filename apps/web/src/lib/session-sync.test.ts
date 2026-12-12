import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSessionSync, type SessionChannelLike, type StorageEventTargetLike } from "./session-sync";

type MessageListener = (event: { data: unknown }) => void;
type StorageListener = (event: { key: string | null; newValue: string | null }) => void;

/** Two channel objects that deliver to each other but never to themselves, like BroadcastChannel across tabs. */
function channelPair(): [SessionChannelLike, SessionChannelLike] {
  const listeners: [Set<MessageListener>, Set<MessageListener>] = [new Set(), new Set()];
  const make = (self: 0 | 1): SessionChannelLike => ({
    postMessage: (message) => {
      for (const listener of listeners[self === 0 ? 1 : 0]) listener({ data: message });
    },
    addEventListener: (_type, listener) => listeners[self].add(listener),
    removeEventListener: (_type, listener) => listeners[self].delete(listener),
  });
  return [make(0), make(1)];
}

describe("createSessionSync over BroadcastChannel", () => {
  it("delivers an announcement to the other tab only", () => {
    const [a, b] = channelPair();
    const tabA = createSessionSync({ channel: a, storage: null, storageEvents: null });
    const tabB = createSessionSync({ channel: b, storage: null, storageEvents: null });
    let seenByA = 0;
    let seenByB = 0;
    tabA.subscribe(() => (seenByA += 1));
    tabB.subscribe(() => (seenByB += 1));

    tabA.announce();
    assert.equal(seenByA, 0);
    assert.equal(seenByB, 1);
  });

  it("ignores unrelated messages and stops after unsubscribe", () => {
    const [a, b] = channelPair();
    const tabB = createSessionSync({ channel: b, storage: null, storageEvents: null });
    let seen = 0;
    const unsubscribe = tabB.subscribe(() => (seen += 1));

    a.postMessage({ type: "something-else" });
    a.postMessage("session-changed");
    a.postMessage(null);
    assert.equal(seen, 0);

    a.postMessage({ type: "session-changed" });
    assert.equal(seen, 1);

    unsubscribe();
    a.postMessage({ type: "session-changed" });
    assert.equal(seen, 1);
  });
});

describe("createSessionSync storage fallback", () => {
  function storageTarget() {
    const listeners = new Set<StorageListener>();
    const target: StorageEventTargetLike = {
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
    return { target, emit: (key: string | null, newValue: string | null) => listeners.forEach((l) => l({ key, newValue })) };
  }

  it("writes a fresh value on every announcement so the storage event always fires", () => {
    const writes: Array<[string, string]> = [];
    const sync = createSessionSync({
      channel: null,
      storage: { setItem: (key, value) => writes.push([key, value]) },
      storageEvents: null,
    });
    sync.announce();
    sync.announce();
    assert.equal(writes.length, 2);
    assert.equal(writes[0]?.[0], writes[1]?.[0]);
    assert.notEqual(writes[0]?.[1], writes[1]?.[1]);
  });

  it("reacts only to its own key and never throws when storage is unavailable", () => {
    const { target, emit } = storageTarget();
    const writes: string[] = [];
    const writer = createSessionSync({
      channel: null,
      storage: { setItem: (key) => writes.push(key) },
      storageEvents: null,
    });
    writer.announce();
    const key = writes[0];
    assert.ok(key);

    const sync = createSessionSync({ channel: null, storage: null, storageEvents: target });
    let seen = 0;
    sync.subscribe(() => (seen += 1));
    emit("sdlc:lastProjectSlug", "x");
    emit(key, null);
    assert.equal(seen, 0);
    emit(key, "1:abc");
    assert.equal(seen, 1);

    const broken = createSessionSync({
      channel: null,
      storage: {
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
      storageEvents: null,
    });
    assert.doesNotThrow(() => broken.announce());
  });
});

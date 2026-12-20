import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { forgetLastProject, readLastProject, rememberLastProject } from "./last-project";
import { LAST_PROJECT_STORAGE_KEY } from "./query-keys";

type GlobalWithWindow = { window?: unknown };

describe("last-project storage", () => {
  const store = new Map<string, string>();
  let originalWindow: unknown;

  beforeEach(() => {
    store.clear();
    originalWindow = (globalThis as GlobalWithWindow).window;
    (globalThis as GlobalWithWindow).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    };
  });

  afterEach(() => {
    (globalThis as GlobalWithWindow).window = originalWindow;
  });

  it("remembers and reads the slug under the shared key", () => {
    rememberLastProject("acme");
    assert.equal(store.get(LAST_PROJECT_STORAGE_KEY), "acme");
    assert.equal(readLastProject(), "acme");
  });

  it("forgets a specific slug only when it is the remembered one", () => {
    rememberLastProject("acme");
    forgetLastProject("other");
    assert.equal(readLastProject(), "acme");
    forgetLastProject("acme");
    assert.equal(readLastProject(), null);
  });

  it("forgets unconditionally without a slug", () => {
    rememberLastProject("acme");
    forgetLastProject();
    assert.equal(readLastProject(), null);
  });

  it("is a no-op without a window", () => {
    (globalThis as GlobalWithWindow).window = undefined;
    rememberLastProject("acme");
    forgetLastProject();
    assert.equal(readLastProject(), null);
    assert.equal(store.size, 0);
  });
});

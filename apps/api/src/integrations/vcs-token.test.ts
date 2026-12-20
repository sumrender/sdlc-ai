import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FAKE_VCS_TOKEN, resolveVcsTokenOrEmpty, resolveVcsTokenOrFake } from "./vcs-token.js";

function runtime(resolve: () => Promise<string>, vcsIsFake: boolean) {
  return { project: { id: "00000000-0000-4000-8000-000000000001" }, resolveVcsToken: resolve, vcsIsFake };
}

describe("vcs-token helpers", () => {
  it("returns the resolved token unchanged", async () => {
    assert.equal(await resolveVcsTokenOrFake(runtime(async () => "ghs_real", false), "test"), "ghs_real");
  });

  it("falls back to empty for live VCS and to the fakes token for fake VCS when resolution fails", async () => {
    const failing = async (): Promise<string> => {
      throw new Error("installation token mint failed");
    };
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      assert.equal(await resolveVcsTokenOrEmpty(runtime(failing, true), "task t1"), "");
      assert.equal(await resolveVcsTokenOrFake(runtime(failing, false), "task t1"), "");
      assert.equal(await resolveVcsTokenOrFake(runtime(failing, true), "task t1"), FAKE_VCS_TOKEN);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 3);
    assert.match(warnings[0] ?? "", /task t1 .*installation token mint failed/);
  });

  it("uses the fakes token when a fake runtime resolves to empty", async () => {
    assert.equal(await resolveVcsTokenOrFake(runtime(async () => "", true), "test"), FAKE_VCS_TOKEN);
    assert.equal(await resolveVcsTokenOrFake(runtime(async () => "", false), "test"), "");
  });
});

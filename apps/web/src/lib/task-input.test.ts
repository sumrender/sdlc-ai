import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { draftUsesExistingRef, parseNewTaskDraft, type NewTaskDraft } from "./task-input";

const base: NewTaskDraft = {
  projectId: "p1",
  title: "",
  description: "",
  issueRef: "",
  pullRef: "",
  force: false,
};

describe("parseNewTaskDraft", () => {
  it("sends the typed title and description for a new Task", () => {
    const parsed = parseNewTaskDraft({ ...base, title: "Add login", description: "details" });
    assert.ok(parsed.success);
    assert.equal(parsed.data.title, "Add login");
    assert.equal(parsed.data.description, "details");
    assert.equal(parsed.data.issueRef, undefined);
  });

  it("drops a stale title and description when an issue reference is used", () => {
    const parsed = parseNewTaskDraft({ ...base, title: "typed earlier", description: "typed earlier", issueRef: " #12 " });
    assert.ok(parsed.success);
    assert.equal(parsed.data.title, undefined);
    assert.equal(parsed.data.description, "");
    assert.equal(parsed.data.issueRef, "#12");
  });

  it("drops them for a pull request reference too", () => {
    const parsed = parseNewTaskDraft({ ...base, title: "x", description: "y", pullRef: "#7" });
    assert.ok(parsed.success);
    assert.equal(parsed.data.title, undefined);
    assert.equal(parsed.data.description, "");
    assert.equal(parsed.data.pullRef, "#7");
  });

  it("is invalid with neither a title nor a reference", () => {
    assert.equal(parseNewTaskDraft(base).success, false);
    assert.equal(parseNewTaskDraft({ ...base, issueRef: "   " }).success, false);
  });

  it("only sets force when requested", () => {
    const off = parseNewTaskDraft({ ...base, title: "t" });
    const on = parseNewTaskDraft({ ...base, title: "t", force: true });
    assert.ok(off.success && on.success);
    assert.equal(off.data.force, undefined);
    assert.equal(on.data.force, true);
  });
});

describe("draftUsesExistingRef", () => {
  it("ignores whitespace-only references", () => {
    assert.equal(draftUsesExistingRef({ issueRef: "  ", pullRef: "" }), false);
    assert.equal(draftUsesExistingRef({ issueRef: "", pullRef: "#1" }), true);
  });
});

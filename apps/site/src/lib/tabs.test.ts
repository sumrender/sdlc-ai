import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTabIndex } from "./tabs";

test("arrow keys move between tabs and wrap at both ends", () => {
  assert.equal(nextTabIndex("ArrowRight", 0, 3), 1);
  assert.equal(nextTabIndex("ArrowRight", 2, 3), 0);
  assert.equal(nextTabIndex("ArrowLeft", 1, 3), 0);
  assert.equal(nextTabIndex("ArrowLeft", 0, 3), 2);
});

test("Home and End jump to the first and last tab", () => {
  assert.equal(nextTabIndex("Home", 2, 3), 0);
  assert.equal(nextTabIndex("End", 0, 3), 2);
});

test("other keys and an empty tablist are left alone", () => {
  assert.equal(nextTabIndex("Tab", 1, 3), null);
  assert.equal(nextTabIndex("Enter", 1, 3), null);
  assert.equal(nextTabIndex("ArrowRight", 0, 0), null);
});

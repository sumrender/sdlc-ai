import assert from "node:assert/strict";
import { test } from "node:test";
import { HERO_PREVIEW_LOGS } from "../../data/site-content";
import { extendTtl, filterPreviewLogs, INITIAL_TTL_MINUTES, LOG_SERVICE_FILTERS } from "./preview-state";

test("extending the TTL adds 30 minutes and stops at 240", () => {
  assert.equal(extendTtl(INITIAL_TTL_MINUTES), 58);
  assert.equal(extendTtl(220), 240);
  assert.equal(extendTtl(240), 240);
});

test("each service filter shows only its own log lines, and none is a dead end", () => {
  assert.deepEqual(filterPreviewLogs("all"), HERO_PREVIEW_LOGS);
  for (const filter of LOG_SERVICE_FILTERS.filter((f) => f !== "all")) {
    const lines = filterPreviewLogs(filter);
    assert.ok(lines.length > 0, `${filter} should have log lines`);
    assert.ok(lines.every((line) => line.service === filter));
  }
});

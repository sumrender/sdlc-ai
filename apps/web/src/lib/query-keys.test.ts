import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  OAUTH_CONTEXT_QUERY_KEY_ROOT,
  artifactTextQueryKey,
  oauthContextQueryKey,
  projectSettingsPrefixKey,
  projectSettingsQueryKey,
  taskPrefixKey,
  taskQueryKey,
} from "./query-keys";

describe("query key prefixes", () => {
  it("keep the exact tuples previously written inline", () => {
    assert.deepEqual(projectSettingsPrefixKey, ["project-settings"]);
    assert.deepEqual(taskPrefixKey, ["task"]);
    assert.deepEqual(artifactTextQueryKey("t1", "a1"), ["artifact-text", "t1", "a1"]);
    assert.deepEqual(artifactTextQueryKey("t1", undefined), ["artifact-text", "t1", undefined]);
    assert.deepEqual(oauthContextQueryKey("client_id=x"), ["oauth-authorize-context", "client_id=x"]);
    assert.equal(OAUTH_CONTEXT_QUERY_KEY_ROOT, "oauth-authorize-context");
  });

  it("are prefixes of the specific keys, so broad invalidation still matches them", () => {
    assert.deepEqual(projectSettingsQueryKey("p1").slice(0, 1), [...projectSettingsPrefixKey]);
    assert.deepEqual(taskQueryKey("t1").slice(0, 1), [...taskPrefixKey]);
    assert.equal(oauthContextQueryKey("q")[0], OAUTH_CONTEXT_QUERY_KEY_ROOT);
  });
});

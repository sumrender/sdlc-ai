import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGitHubRef } from "./api.js";

describe("parseGitHubRef", () => {
  it("parses plain numeric issue/PR references", () => {
    assert.equal(parseGitHubRef("42"), 42);
    assert.equal(parseGitHubRef("#42"), 42);
    assert.equal(parseGitHubRef("  #123  "), 123);
  });

  it("parses valid github.com and www.github.com issue and PR URLs", () => {
    assert.equal(parseGitHubRef("https://github.com/owner/repo/issues/5"), 5);
    assert.equal(parseGitHubRef("https://github.com/owner/repo/pull/19"), 19);
    assert.equal(parseGitHubRef("http://www.github.com/owner/repo/pull/21/files?w=1#diff"), 21);
  });

  it("rejects lookalike hosts, embedded github.com paths, and non-http protocols", () => {
    assert.equal(parseGitHubRef("https://evil.example/github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("https://notgithub.com/o/r/pull/5"), null);
    assert.equal(parseGitHubRef("https://github.com.evil.example/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("javascript:github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("github.com/o/r/issues/5"), null);
    assert.equal(parseGitHubRef("https://github.com/o/r/commits/123"), null);
  });
});

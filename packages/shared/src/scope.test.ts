import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProjectConfigV3Schema } from "./config.js";
import { affectedComponents, applicableReviewers, matchGlob, topologicalSortComponents } from "./scope.js";

describe("matchGlob", () => {
  it("supports **, *, ?, braces, dotfiles, normalization, and directory prefixes", () => {
    assert.equal(matchGlob("README.md", "**/*.md"), true);
    assert.equal(matchGlob("docs/adr/001.md", "**/*.md"), true);
    assert.equal(matchGlob("docs/adr/001.md", "docs/**"), true);
    assert.equal(matchGlob("docs-extra/001.md", "docs/**"), false);
    assert.equal(matchGlob("README.md", "*.md"), true);
    assert.equal(matchGlob("docs/README.md", "*.md"), false);
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/web/**"), true);
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/web/"), true);
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/*/src/App.tsx"), true);
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/web/src/App.ts?"), true);
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/web/src/App.t?"), false);

    // Leading ./, leading/trailing slashes, backslashes
    assert.equal(matchGlob("./foo/bar.ts", "foo/bar.ts"), true);
    assert.equal(matchGlob("foo/bar.ts", "./foo/bar.ts"), true);
    assert.equal(matchGlob("/foo/bar.ts/", "/foo/**"), true);
    assert.equal(matchGlob("packages/shared/src/index.ts", "packages/*/src/**"), true);
    assert.equal(matchGlob(".env", ".env"), true);
    assert.equal(matchGlob(".env", "*"), true);
    assert.equal(matchGlob(".opencode/agent/x.md", ".opencode/**"), true);
    assert.equal(matchGlob(".opencode/agent/x.md", "**/*.md"), true);
    assert.equal(matchGlob("src/index.ts", "."), true);
    assert.equal(matchGlob("src/index.ts", "./"), true);
    assert.equal(matchGlob(".", "**/*"), false);

    // Brace expansion including nested braces and directory prefixes
    assert.equal(matchGlob("apps/web/src/App.tsx", "apps/web/src/**/*.{ts,tsx}"), true);
    assert.equal(matchGlob("apps/web/src/App.ts", "apps/web/src/**/*.{ts,tsx}"), true);
    assert.equal(matchGlob("apps/web/src/App.js", "apps/web/src/**/*.{ts,tsx}"), false);
    assert.equal(matchGlob("packages/shared/src/index.ts", "{apps,packages}/*/{src,test}/**/*.{ts,tsx}"), true);
    assert.equal(matchGlob("apps/web/index.html", "{apps/web,apps/api}"), true);
    assert.equal(matchGlob("apps/other/index.html", "{apps/web,apps/api}"), false);
  });
});

describe("topologicalSortComponents", () => {
  it("orders dependencies before dependents", () => {
    const sorted = topologicalSortComponents([
      { id: "ui", dependsOn: ["cli"] },
      { id: "cli", dependsOn: ["core"] },
      { id: "core", dependsOn: [] },
    ]);
    assert.deepEqual(
      sorted.map((c) => c.id),
      ["core", "cli", "ui"],
    );
  });

  it("throws on cycles and unknown dependencies", () => {
    assert.throws(
      () =>
        topologicalSortComponents([
          { id: "a", dependsOn: ["b"] },
          { id: "b", dependsOn: ["a"] },
        ]),
      /cycle/i,
    );
    assert.throws(
      () => topologicalSortComponents([{ id: "a", dependsOn: ["missing"] }]),
      /unknown component/i,
    );
  });
});

describe("affectedComponents & applicableReviewers", () => {
  const config = ProjectConfigV3Schema.parse({
    version: 3,
    scope: {
      globalPaths: ["package.json", "pnpm-lock.yaml"],
      ignorePaths: ["**/*.md", "docs/**"],
    },
    components: [
      { id: "core", name: "Core", dir: "packages/core", paths: ["packages/core/**"] },
      { id: "cli", name: "CLI", dir: "packages/cli", paths: ["packages/cli/**"], dependsOn: ["core"] },
      { id: "ui", name: "UI", dir: "packages/ui", paths: ["packages/ui/**"], dependsOn: ["cli"] },
      { id: "docs-site", name: "Docs Site", dir: "apps/site", paths: ["apps/site/**"] },
    ],
    reviewers: [
      { id: "core-rev", name: "Core Rev", checklist: ["Check core"], appliesTo: ["core"] },
      { id: "ui-rev", name: "UI Rev", checklist: ["Check ui"], appliesTo: ["ui"] },
      { id: "sec-rev", name: "Security", preset: "security", checklist: ["Check sec"], appliesTo: "all" },
    ],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING" },
      { id: "development", name: "Development", kind: "DEVELOPMENT" },
      { id: "review", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["core-rev", "ui-rev", "sec-rev"] },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
    ],
  });

  it("returns all components on null diff and empty on [] or ignored-only diffs (even inside component paths)", () => {
    assert.deepEqual(
      affectedComponents(config, null).map((c) => c.id),
      ["core", "docs-site", "cli", "ui"],
    );
    assert.deepEqual(affectedComponents(config, []), []);
    assert.deepEqual(affectedComponents(config, ["README.md", "docs/architecture.md", "packages/core/README.md"]), []);
  });

  it("propagates 3+ levels in topological order even when components[] was authored in reverse order", () => {
    const reverseConfig = ProjectConfigV3Schema.parse({
      ...config,
      components: [...config.components].reverse(),
    });
    assert.deepEqual(
      affectedComponents(reverseConfig, ["packages/core/src/lib.ts"]).map((c) => c.id),
      ["core", "cli", "ui"],
    );
  });

  it("fans out to all components when a globalPath is touched (after ignoring ignorePaths)", () => {
    assert.deepEqual(
      affectedComponents(config, ["README.md", "package.json"]).map((c) => c.id),
      ["core", "docs-site", "cli", "ui"],
    );
  });

  it("propagates transitively to reverse dependents (cli -> ui, core -> cli -> ui)", () => {
    assert.deepEqual(
      affectedComponents(config, ["packages/cli/src/index.ts"]).map((c) => c.id),
      ["cli", "ui"],
    );
    assert.deepEqual(
      affectedComponents(config, ["packages/core/src/lib.ts"]).map((c) => c.id),
      ["core", "cli", "ui"],
    );
    assert.deepEqual(
      affectedComponents(config, ["packages/ui/src/App.tsx"]).map((c) => c.id),
      ["ui"],
    );
  });

  it("filters applicableReviewers by affected components and allowedReviewerIds", () => {
    const cliAffected = affectedComponents(config, ["packages/cli/src/index.ts"]).map((c) => c.id);
    assert.deepEqual(
      applicableReviewers(config, cliAffected).map((r) => r.id),
      ["ui-rev", "sec-rev"],
    );
    assert.deepEqual(
      applicableReviewers(config, cliAffected, ["ui-rev"]).map((r) => r.id),
      ["ui-rev"],
    );
  });

  it("keeps test-only edits leaf-only without fanning out across dependsOn", () => {
    assert.deepEqual(
      affectedComponents(config, ["packages/core/src/lib.test.ts"]).map((c) => c.id),
      ["core"],
    );
    assert.deepEqual(
      affectedComponents(config, ["packages/core/Tests/FooTests.cs"]).map((c) => c.id),
      ["core"],
    );
    assert.deepEqual(
      affectedComponents(config, ["packages/core/e2e/smoke.spec.ts"]).map((c) => c.id),
      ["core"],
    );
  });

  it("fans out when a dependency has mixed test and production edits", () => {
    assert.deepEqual(
      affectedComponents(config, ["packages/core/src/lib.test.ts", "packages/core/src/lib.ts"]).map((c) => c.id),
      ["core", "cli", "ui"],
    );
  });

  it("respects per-component testPaths overrides and explicit opt-out ([])", () => {
    const customConfig = ProjectConfigV3Schema.parse({
      ...config,
      components: [
        { id: "core", name: "Core", dir: "packages/core", paths: ["packages/core/**"], testPaths: ["packages/core/specs/**"] },
        { id: "cli", name: "CLI", dir: "packages/cli", paths: ["packages/cli/**"], dependsOn: ["core"], testPaths: [] },
        { id: "ui", name: "UI", dir: "packages/ui", paths: ["packages/ui/**"], dependsOn: ["cli"] },
      ],
    });

    // Matches custom testPaths on core -> leaf-only
    assert.deepEqual(
      affectedComponents(customConfig, ["packages/core/specs/check.txt"]).map((c) => c.id),
      ["core"],
    );
    // Does not match custom testPaths on core even with .test.ts -> fans out
    assert.deepEqual(
      affectedComponents(customConfig, ["packages/core/src/fixture.test.ts"]).map((c) => c.id),
      ["core", "cli", "ui"],
    );
    // Explicit testPaths: [] opts out of heuristic -> fans out even for .test.ts
    assert.deepEqual(
      affectedComponents(customConfig, ["packages/cli/src/cmd.test.ts"]).map((c) => c.id),
      ["cli", "ui"],
    );
  });
});

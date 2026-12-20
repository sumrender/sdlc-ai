import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveActiveRoute, resolveActiveProject, type ActiveProjectHints } from "./active-route";

describe("deriveActiveRoute", () => {
  it("treats the project board as a project route", () => {
    const s = deriveActiveRoute("/projects/$slug/", { slug: "acme" });
    assert.equal(s.urlSlug, "acme");
    assert.equal(s.onBoard, true);
    assert.equal(s.onSettings, false);
    assert.equal(s.onE2e, false);
    assert.equal(s.onProjectRoute, true);
  });

  it("flags project settings and e2e list without the board", () => {
    const settings = deriveActiveRoute("/projects/$slug/settings", { slug: "acme" });
    assert.deepEqual([settings.onSettings, settings.onBoard, settings.onE2e], [true, false, false]);
    const e2e = deriveActiveRoute("/projects/$slug/e2e", { slug: "acme" });
    assert.deepEqual([e2e.onE2e, e2e.onE2eRun, e2e.onBoard, e2e.onSettings], [true, false, false, false]);
  });

  it("reads the task id only on the task route", () => {
    const task = deriveActiveRoute("/tasks/$id", { id: "t1" });
    assert.equal(task.taskId, "t1");
    assert.equal(task.e2eRunId, null);
    assert.equal(task.onTask, true);
    assert.equal(task.onProjectRoute, true);
    assert.equal(task.urlSlug, null);
  });

  it("reads the e2e run id only on the e2e run route", () => {
    const run = deriveActiveRoute("/e2e-runs/$id", { id: "r1" });
    assert.equal(run.e2eRunId, "r1");
    assert.equal(run.taskId, null);
    assert.deepEqual([run.onE2e, run.onE2eRun, run.onProjectRoute], [true, true, true]);
  });

  it("flags the control-plane and new-project pages", () => {
    assert.equal(deriveActiveRoute("/settings/mcp", {}).onMcpSettings, true);
    assert.equal(deriveActiveRoute("/settings/org", {}).onOrgSettings, true);
    const fresh = deriveActiveRoute("/projects/new", {});
    assert.equal(fresh.onNewProject, true);
    assert.equal(fresh.urlSlug, null);
    assert.equal(fresh.onProjectRoute, false);
  });

  it("returns no active section for the root/not-found leaf or no match", () => {
    for (const leaf of ["__root__", "/", undefined] as const) {
      const s = deriveActiveRoute(leaf, { slug: "acme", id: "x" });
      assert.equal(s.urlSlug, null);
      assert.equal(s.taskId, null);
      assert.equal(s.e2eRunId, null);
      assert.equal(s.onProjectRoute, false);
      assert.equal(s.onBoard, false);
    }
  });
});

describe("resolveActiveProject", () => {
  const projects = [
    { id: "p1", slug: "one", archivedAt: null },
    { id: "p2", slug: "two", archivedAt: "2024-01-01T00:00:00.000Z" },
    { id: "p3", slug: "three", archivedAt: null },
  ];
  const none: ActiveProjectHints = {
    urlSlug: null,
    taskProjectId: null,
    e2eProjectId: null,
    e2eProjectSlug: null,
    savedSlug: null,
  };

  it("prefers the URL slug, even for an archived project", () => {
    assert.equal(resolveActiveProject(projects, { ...none, urlSlug: "two", taskProjectId: "p3" })?.id, "p2");
  });

  it("falls back through task, e2e id, e2e slug", () => {
    assert.equal(resolveActiveProject(projects, { ...none, taskProjectId: "p3", e2eProjectId: "p1" })?.id, "p3");
    assert.equal(resolveActiveProject(projects, { ...none, e2eProjectId: "p2", e2eProjectSlug: "three" })?.id, "p2");
    assert.equal(resolveActiveProject(projects, { ...none, e2eProjectSlug: "three" })?.id, "p3");
  });

  it("uses the saved slug only for a non-archived project", () => {
    assert.equal(resolveActiveProject(projects, { ...none, savedSlug: "three" })?.id, "p3");
    assert.equal(resolveActiveProject(projects, { ...none, savedSlug: "two" })?.id, "p1");
  });

  it("returns the first non-archived project, or null", () => {
    assert.equal(resolveActiveProject(projects, none)?.id, "p1");
    assert.equal(resolveActiveProject([{ id: "p2", slug: "two", archivedAt: "2024-01-01T00:00:00.000Z" }], none), null);
  });
});

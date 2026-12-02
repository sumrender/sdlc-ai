import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildBoardColumns, findBlockingTask, findBlockingTasks, isActiveStage, isActiveTask } from "./board.js";
import { ProjectConfigV3Schema } from "./config.js";

const config = ProjectConfigV3Schema.parse({
  version: 3,
  components: [{ id: "app", name: "App" }],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "gate", name: "Quality Gate", kind: "COMMAND_GATE", commands: [{ name: "test", command: "pnpm test" }] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
});

describe("buildBoardColumns", () => {
  it("builds TODO, configured pipeline stages in order, and DONE", () => {
    const cols = buildBoardColumns(config, [
      { id: "t1", stageId: "TODO", stageKind: "TODO" as const },
      { id: "t2", stageId: "gate", stageKind: "COMMAND_GATE" as const },
      { id: "t3", stageId: "DONE", stageKind: "DONE" as const },
    ]);

    assert.deepEqual(
      cols.map((c) => ({ id: c.id, archived: c.archived, count: c.tasks.length })),
      [
        { id: "TODO", archived: false, count: 1 },
        { id: "planning", archived: false, count: 0 },
        { id: "development", archived: false, count: 0 },
        { id: "gate", archived: false, count: 1 },
        { id: "human-review", archived: false, count: 0 },
        { id: "DONE", archived: false, count: 1 },
      ],
    );
  });

  it("synthesizes archived orphaned columns deterministically regardless of task ordering", () => {
    const colsA = buildBoardColumns(config, [
      { id: "t1", stageId: "removed-verify", stageKind: "VERIFY_COMPONENT" as const },
      { id: "t2", stageId: "removed-verify", stageKind: "VERIFY_COMPONENT" as const },
      { id: "t3", stageId: "alpha-orphan", stageKind: "COMMAND_GATE" as const },
    ]);
    const colsB = buildBoardColumns(config, [
      { id: "t3", stageId: "alpha-orphan", stageKind: "COMMAND_GATE" as const },
      { id: "t2", stageId: "removed-verify", stageKind: "VERIFY_COMPONENT" as const },
      { id: "t1", stageId: "removed-verify", stageKind: "VERIFY_COMPONENT" as const },
    ]);

    assert.deepEqual(
      colsA.map((c) => ({ id: c.id, archived: c.archived, count: c.tasks.length })),
      colsB.map((c) => ({ id: c.id, archived: c.archived, count: c.tasks.length })),
    );

    const orphan = colsA.find((c) => c.id === "removed-verify");
    assert.ok(orphan);
    assert.equal(orphan.archived, true);
    assert.equal(orphan.kind, "VERIFY_COMPONENT");
    assert.equal(orphan.tasks.length, 2);
    assert.equal(colsA[0]?.id, "TODO");
    assert.equal(colsA[colsA.length - 1]?.id, "DONE");
  });
});

describe("isActiveStage & findBlockingTasks", () => {
  it("treats TODO, DONE, and DEPLOY as non-blocking", () => {
    assert.equal(isActiveStage("TODO"), false);
    assert.equal(isActiveStage("DONE"), false);
    assert.equal(isActiveStage("DEPLOY"), false);
    assert.equal(isActiveStage("PLANNING"), true);
    assert.equal(isActiveStage("DEVELOPMENT"), true);
    assert.equal(isActiveStage("VERIFY_COMPONENT"), true);
    assert.equal(isActiveStage("COMMAND_GATE"), true);
    assert.equal(isActiveStage("AGENT_REVIEW"), true);
    assert.equal(isActiveStage("HUMAN_REVIEW"), true);
  });

  it("enforces project concurrency limit excluding candidate task", () => {
    const tasks = [
      { id: "t1", stageKind: "DEVELOPMENT" as const },
      { id: "t2", stageKind: "TODO" as const },
      { id: "t3", stageKind: "DEPLOY" as const },
    ];
    assert.equal(findBlockingTask(tasks, "t2")?.id, "t1");
    assert.deepEqual(findBlockingTasks(tasks, "t2", 2), []);
    assert.equal(findBlockingTask(tasks, "t1"), null);
  });

  it("treats RUNNING and PAUSED as blocking concurrency while WAITING, FAILED, and COMPLETED do not block", () => {
    assert.equal(isActiveTask({ stageKind: "DEVELOPMENT", status: "RUNNING" }), true);
    assert.equal(isActiveTask({ stageKind: "DEVELOPMENT", status: "PAUSED" }), true);
    assert.equal(isActiveTask({ stageKind: "PLANNING", status: "WAITING" }), false);
    assert.equal(isActiveTask({ stageKind: "HUMAN_REVIEW", status: "WAITING" }), false);
    assert.equal(isActiveTask({ stageKind: "DEVELOPMENT", status: "FAILED" }), false);
    assert.equal(isActiveTask({ stageKind: "HUMAN_REVIEW", status: "COMPLETED" }), false);
    const tasks = [
      { id: "t1", stageKind: "DEVELOPMENT" as const, status: "PAUSED" as const },
      { id: "t2", stageKind: "PLANNING" as const, status: "FAILED" as const },
      { id: "t3", stageKind: "HUMAN_REVIEW" as const, status: "WAITING" as const },
      { id: "t4", stageKind: "PLANNING" as const, status: "WAITING" as const },
      { id: "t5", stageKind: "TODO" as const, status: "READY" as const },
    ];
    assert.deepEqual(
      findBlockingTasks(tasks, "t5", 1).map((t) => t.id),
      ["t1"],
    );
    assert.deepEqual(
      findBlockingTasks(
        tasks.filter((t) => t.id !== "t1"),
        "t5",
        1,
      ),
      [],
    );
  });
});

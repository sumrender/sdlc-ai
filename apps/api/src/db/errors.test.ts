import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findPgError, isPgUniqueViolation, pgErrorCode } from "./errors.js";

describe("findPgError", () => {
  it("finds a matching code through nested causes and reads the constraint name", () => {
    const pg = { code: "23505", constraint_name: "projects_preview_slug_key" };
    const wrapped = new Error("insert failed", { cause: new Error("driver", { cause: pg }) });
    assert.deepEqual(findPgError(wrapped, (code) => code === "23505"), {
      code: "23505",
      constraint: "projects_preview_slug_key",
    });
    assert.equal(isPgUniqueViolation(wrapped), true);
    assert.equal(pgErrorCode(wrapped), "23505");
  });

  it("prefers `constraint` over `constraint_name` and omits it when absent", () => {
    assert.deepEqual(findPgError({ code: "23505", constraint: "a", constraint_name: "b" }, () => true), {
      code: "23505",
      constraint: "a",
    });
    assert.deepEqual(findPgError({ code: "40001" }, () => true), { code: "40001" });
  });

  it("ignores non-string codes, non-matching codes and causes deeper than 5 levels", () => {
    assert.equal(findPgError({ code: 23505 }, () => true), null);
    assert.equal(findPgError({ code: "23503" }, (code) => code === "23505"), null);
    let deep: unknown = { code: "23505" };
    for (let i = 0; i < 5; i += 1) deep = { cause: deep };
    assert.equal(isPgUniqueViolation(deep), false);
    assert.equal(pgErrorCode(null), null);
  });
});

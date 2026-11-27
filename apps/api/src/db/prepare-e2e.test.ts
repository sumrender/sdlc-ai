import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { assertIsolatedArtifactsDir, assertIsolatedE2eDatabase } from "./prepare-e2e.js";

describe("assertIsolatedE2eDatabase", () => {
  it("rejects the default sdlc database and matching protected dev database names", () => {
    assert.throws(
      () => assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/sdlc"),
      /protected database "sdlc"/,
    );
    assert.throws(
      () =>
        assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/my_dev_db", {
          protectedDbName: "my_dev_db",
        }),
      /protected database "my_dev_db"/,
    );
  });

  it("rejects non-test database names and invalid identifiers", () => {
    assert.throws(
      () => assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/prod"),
      /must end with "_e2e" or "_test"/,
    );
    assert.throws(
      () => assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/sdlc_e2e;DROP"),
      /invalid database name/,
    );
  });

  it("accepts *_e2e and *_test database names and returns a /postgres adminUrl", () => {
    const res = assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/sdlc_e2e", {
      protectedDbName: "sdlc",
    });
    assert.equal(res.dbName, "sdlc_e2e");
    assert.equal(res.adminUrl, "postgres://sdlc:sdlc@localhost:5959/postgres");

    const testDb = assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/custom_test", {
      protectedDbName: "sdlc",
    });
    assert.equal(testDb.dbName, "custom_test");
  });

  it("allows shared DB only when allowShared is explicitly true", () => {
    const res = assertIsolatedE2eDatabase("postgres://sdlc:sdlc@localhost:5959/sdlc", {
      protectedDbName: "sdlc",
      allowShared: true,
    });
    assert.equal(res.dbName, "sdlc");
  });
});

describe("assertIsolatedArtifactsDir", () => {
  const repoRoot = "/tmp/fake-repo";

  it("rejects repo root and default dev artifact directories", () => {
    assert.throws(() => assertIsolatedArtifactsDir(repoRoot, repoRoot), /protected directory/);
    assert.throws(
      () => assertIsolatedArtifactsDir(path.join(repoRoot, "artifacts"), repoRoot),
      /protected directory/,
    );
    assert.throws(
      () => assertIsolatedArtifactsDir(path.join(repoRoot, "apps/api/artifacts"), repoRoot),
      /protected directory/,
    );
  });

  it("accepts dedicated isolated E2E artifact paths", () => {
    const dir = path.join(repoRoot, ".sdlc-run/e2e-artifacts");
    assert.equal(assertIsolatedArtifactsDir(dir, repoRoot), path.resolve(dir));
  });
});

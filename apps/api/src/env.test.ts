import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EnvSchema, isDockerExecutionPlane } from "./env.js";

describe("EnvSchema EXECUTION_PLANE", () => {
  it("defaults EXECUTION_PLANE to local-docker and accepts local-docker and docker", () => {
    const base = { DATABASE_URL: "postgres://sdlc:sdlc@localhost:5959/sdlc" };

    const defaulted = EnvSchema.parse(base);
    assert.equal(defaulted.EXECUTION_PLANE, "local-docker");
    assert.equal(isDockerExecutionPlane(defaulted.EXECUTION_PLANE), true);

    const localDocker = EnvSchema.parse({ ...base, EXECUTION_PLANE: "local-docker" });
    assert.equal(localDocker.EXECUTION_PLANE, "local-docker");
    assert.equal(isDockerExecutionPlane(localDocker.EXECUTION_PLANE), true);

    const legacyDocker = EnvSchema.parse({ ...base, EXECUTION_PLANE: "docker" });
    assert.equal(legacyDocker.EXECUTION_PLANE, "docker");
    assert.equal(isDockerExecutionPlane(legacyDocker.EXECUTION_PLANE), true);

    const fake = EnvSchema.parse({ ...base, EXECUTION_PLANE: "fake" });
    assert.equal(isDockerExecutionPlane(fake.EXECUTION_PLANE), false);
  });
});

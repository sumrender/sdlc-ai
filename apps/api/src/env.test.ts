import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_IMAGE } from "@sdlc-ai/shared";
import { EnvSchema, isDockerExecutionPlane } from "./env.js";

describe("EnvSchema EXECUTION_PLANE & image defaults", () => {
  it("defaults EXECUTION_PLANE, RUNTIME_IMAGE, and SANDBOX_IMAGE and accepts local-docker and docker", () => {
    const base = { DATABASE_URL: "postgres://sdlc:sdlc@localhost:3997/sdlc" };

    const defaulted = EnvSchema.parse(base);
    assert.equal(defaulted.PORT, 3998);
    assert.equal(defaulted.CONTROL_PLANE_URL, "http://localhost:3999");
    assert.equal(defaulted.EXECUTION_PLANE, "local-docker");
    assert.equal(defaulted.RUNTIME_IMAGE, "sdlc-ai-runtime:local");
    assert.equal(defaulted.SANDBOX_IMAGE, DEFAULT_RUNTIME_IMAGE);
    assert.equal(defaulted.MODEL_DEVELOPER, "opencode/deepseek-v4.1-flash-free");
    assert.equal(defaulted.MODEL_FAST, "opencode/deepseek-v4.1-flash-free");
    assert.equal(defaulted.TASK_SANDBOX_MODE, "persistent");
    assert.equal(defaulted.TASK_SANDBOX_IDLE_TIMEOUT_SEC, 1200);
    assert.equal(isDockerExecutionPlane(defaulted.EXECUTION_PLANE), true);

    const localDocker = EnvSchema.parse({ ...base, EXECUTION_PLANE: "local-docker" });
    assert.equal(localDocker.EXECUTION_PLANE, "local-docker");
    assert.equal(isDockerExecutionPlane(localDocker.EXECUTION_PLANE), true);

    const legacyDocker = EnvSchema.parse({ ...base, EXECUTION_PLANE: "docker" });
    assert.equal(legacyDocker.EXECUTION_PLANE, "docker");
    assert.equal(isDockerExecutionPlane(legacyDocker.EXECUTION_PLANE), true);

    const fake = EnvSchema.parse({ ...base, EXECUTION_PLANE: "fake" });
    assert.equal(isDockerExecutionPlane(fake.EXECUTION_PLANE), false);
    assert.equal("ECS_EFS_ACCESS_POINT_ID" in defaulted, false);
  });

  it("computes AUTH_MODE, ALLOW_PLATFORM_LLM_FALLBACK, SESSION_TTL_DAYS, and production guard", () => {
    const base = { DATABASE_URL: "postgres://sdlc:sdlc@localhost:3997/sdlc" };
    const prevNodeEnv = process.env.NODE_ENV;

    try {
      process.env.NODE_ENV = "development";

      const prodDefaults = EnvSchema.parse(base);
      assert.equal(prodDefaults.AUTH_MODE, "required");
      assert.equal(prodDefaults.ALLOW_PLATFORM_LLM_FALLBACK, false);
      assert.equal(prodDefaults.SESSION_TTL_DAYS, 14);

      const fakesDefaults = EnvSchema.parse({ ...base, SDLC_FAKES: "true" });
      assert.equal(fakesDefaults.AUTH_MODE, "dev");
      assert.equal(fakesDefaults.ALLOW_PLATFORM_LLM_FALLBACK, true);

      const fakesRequired = EnvSchema.parse({ ...base, SDLC_FAKES: "true", AUTH_MODE: "required" });
      assert.equal(fakesRequired.AUTH_MODE, "required");
      assert.equal(fakesRequired.ALLOW_PLATFORM_LLM_FALLBACK, true);

      const devExplicit = EnvSchema.parse({
        ...base,
        AUTH_MODE: "dev",
        ALLOW_PLATFORM_LLM_FALLBACK: "0",
        SESSION_TTL_DAYS: "30",
      });
      assert.equal(devExplicit.AUTH_MODE, "dev");
      assert.equal(devExplicit.ALLOW_PLATFORM_LLM_FALLBACK, false);
      assert.equal(devExplicit.SESSION_TTL_DAYS, 30);

      assert.throws(() => EnvSchema.parse({ ...base, SESSION_TTL_DAYS: "0" }));
      assert.throws(() => EnvSchema.parse({ ...base, SESSION_TTL_DAYS: "91" }));

      process.env.NODE_ENV = "production";
      assert.doesNotThrow(() => EnvSchema.parse({ ...base, AUTH_MODE: "required" }));
      assert.throws(
        () => EnvSchema.parse({ ...base, AUTH_MODE: "dev" }),
        /AUTH_MODE must be 'required' in production/,
      );
      assert.throws(
        () => EnvSchema.parse({ ...base, SDLC_FAKES: "true" }),
        /AUTH_MODE must be 'required' in production/,
      );
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });
});

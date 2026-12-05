import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DeployTargetConfig } from "@sdlc-ai/shared";
import { HttpHealthDeployProvider } from "./http-health.js";

function makeTarget(overrides: Partial<DeployTargetConfig["config"]> = {}): DeployTargetConfig {
  return {
    id: "prod-health",
    name: "Prod Health",
    componentId: "api",
    provider: "http-health",
    config: {
      healthUrl: "https://api.example.com/health",
      ...overrides,
    },
  };
}

describe("HttpHealthDeployProvider", () => {
  it("passes redirect: 'error' to fetch and rejects simulated 302 redirects cleanly without leaking secrets", async () => {
    const provider = new HttpHealthDeployProvider();
    let seenRedirect: RequestRedirect | undefined;

    const result = await provider.triggerOrPoll(
      makeTarget({ healthUrl: "https://1.1.1.1/health?token=${{ secrets.DEPLOY_TOKEN }}" }),
      "abcdef1234567890",
      {
        secrets: { DEPLOY_TOKEN: "super-secret-health-token" },
        fetch: async (_input, init) => {
          seenRedirect = init?.redirect;
          if (init?.redirect === "error") {
            throw new TypeError(
              "Failed to fetch https://1.1.1.1/health?token=super-secret-health-token: redirect mode is set to error",
            );
          }
          return new Response(null, {
            status: 302,
            headers: { Location: "http://169.254.169.254/latest/meta-data" },
          });
        },
      },
    );

    assert.equal(seenRedirect, "error");
    assert.equal(result.status, "BUILDING");
    assert.match(result.error ?? "", /redirect/i);
    assert.equal((result.error ?? "").includes("super-secret-health-token"), false);
  });

  it("blocks private/metadata healthUrl targets before calling fetch", async () => {
    const provider = new HttpHealthDeployProvider();
    let fetchCalled = false;

    const result = await provider.triggerOrPoll(
      makeTarget({ healthUrl: "http://169.254.169.254/latest/meta-data" }),
      "abcdef1234567890",
      {
        secrets: {},
        fetch: async () => {
          fetchCalled = true;
          return new Response("ok", { status: 200 });
        },
      },
    );

    assert.equal(fetchCalled, false);
    assert.equal(result.status, "FAILED");
    assert.match(result.error ?? "", /forbidden/i);
  });

  it("returns LIVE when health check responds 200 and shaHeader matches", async () => {
    const provider = new HttpHealthDeployProvider();
    let seenRedirect: RequestRedirect | undefined;

    const result = await provider.triggerOrPoll(
      makeTarget({ healthUrl: "https://1.1.1.1/health", shaHeader: "x-commit-sha" }),
      "abcdef1234567890",
      {
        secrets: {},
        fetch: async (_input, init) => {
          seenRedirect = init?.redirect;
          return new Response("ok", {
            status: 200,
            headers: { "x-commit-sha": "abcdef1234567890" },
          });
        },
      },
    );

    assert.equal(seenRedirect, "error");
    assert.equal(result.status, "LIVE");
    assert.equal(result.providerRef, "abcdef1234567890");
  });
});

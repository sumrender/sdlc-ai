import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mintRunTokenForStage,
  resolveRunTokenSecret,
  RunTokenError,
  scopesForStage,
  signRunToken,
  signSandboxToken,
  verifyRunToken,
  verifySandboxToken,
} from "./run-tokens.js";

const TEST_SECRET = "test-run-token-signing-secret-32bytes";
const ORG_ID = "11111111-1111-4111-8111-111111111111";

describe("resolveRunTokenSecret", () => {
  it("prefers explicit RUN_TOKEN_SECRET over SECRETS_ENCRYPTION_KEY", () => {
    const a = resolveRunTokenSecret("explicit-secret", "master-key");
    const b = resolveRunTokenSecret("explicit-secret", "different-master");
    assert.equal(Buffer.compare(a, b), 0);
  });

  it("deterministically derives key from SECRETS_ENCRYPTION_KEY when RUN_TOKEN_SECRET is unset", () => {
    const a = resolveRunTokenSecret(undefined, "0123456789abcdef0123456789abcdef");
    const b = resolveRunTokenSecret("", "0123456789abcdef0123456789abcdef");
    const c = resolveRunTokenSecret(undefined, "fedcba9876543210fedcba9876543210");
    assert.equal(Buffer.compare(a, b), 0);
    assert.notEqual(Buffer.compare(a, c), 0);
    assert.equal(a.length, 32);
  });

  it("returns a stable ephemeral dev secret when neither key is set", () => {
    const a = resolveRunTokenSecret(undefined, undefined);
    const b = resolveRunTokenSecret(undefined, undefined);
    assert.equal(Buffer.compare(a, b), 0);
    assert.equal(a.length, 32);
  });
});

describe("signRunToken & verifyRunToken", () => {
  it("mints and verifies HS256 JWT claims", () => {
    const nowSec = 1_700_000_000;
    const token = signRunToken(
      {
        orgId: ORG_ID,
        runId: "run-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: "task/1-feat",
        scopes: ["spec", "logs", "git:read", "git:push"],
        iat: nowSec,
        exp: nowSec + 600,
      },
      TEST_SECRET,
    );

    const claims = verifyRunToken(token, TEST_SECRET, { nowMs: (nowSec + 100) * 1000 });
    assert.equal(claims.orgId, ORG_ID);
    assert.equal(claims.runId, "run-1");
    assert.equal(claims.taskId, "task-1");
    assert.equal(claims.projectId, "proj-1");
    assert.equal(claims.stageId, "dev");
    assert.equal(claims.allowedBranch, "task/1-feat");
    assert.deepEqual(claims.scopes, ["spec", "logs", "git:read", "git:push"]);
  });

  it("rejects non-UUID orgId on signRunToken and signSandboxToken", () => {
    assert.throws(() =>
      signRunToken(
        {
          orgId: "not-a-uuid",
          runId: "run-1",
          taskId: "task-1",
          projectId: "proj-1",
          stageId: "dev",
          allowedBranch: null,
          scopes: ["spec"],
        },
        TEST_SECRET,
      ),
    );
    assert.throws(() =>
      signSandboxToken(
        {
          orgId: "not-a-uuid",
          sandboxId: "sb-1",
          taskId: "task-1",
          projectId: "proj-1",
        },
        TEST_SECRET,
      ),
    );
  });

  it("rejects expired tokens with EXPIRED code", () => {
    const nowSec = 1_700_000_000;
    const token = signRunToken(
      {
        orgId: ORG_ID,
        runId: "run-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        allowedBranch: null,
        scopes: ["spec"],
        iat: nowSec,
        exp: nowSec + 60,
      },
      TEST_SECRET,
    );

    assert.throws(
      () => verifyRunToken(token, TEST_SECRET, { nowMs: (nowSec + 60) * 1000 }),
      (err: unknown) => err instanceof RunTokenError && err.code === "EXPIRED",
    );
  });

  it("rejects wrong secret and tampered tokens", () => {
    const nowSec = 1_700_000_000;
    const token = signRunToken(
      {
        orgId: ORG_ID,
        runId: "run-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        allowedBranch: null,
        scopes: ["spec"],
        iat: nowSec,
        exp: nowSec + 300,
      },
      TEST_SECRET,
    );

    assert.throws(
      () => verifyRunToken(token, "wrong-secret", { nowMs: nowSec * 1000 }),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_SIGNATURE",
    );

    const [h, p, s] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        orgId: ORG_ID,
        runId: "run-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        allowedBranch: "main",
        scopes: ["spec", "git:push"],
        iat: nowSec,
        exp: nowSec + 300,
      }),
    ).toString("base64url");
    assert.throws(
      () => verifyRunToken(`${h}.${tamperedPayload}.${s}`, TEST_SECRET, { nowMs: nowSec * 1000 }),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_SIGNATURE",
    );

    assert.throws(
      () => verifyRunToken("not-a-jwt", TEST_SECRET),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_FORMAT",
    );
  });
});

describe("stage scope enforcement", () => {
  it("never includes git:push in PLANNING or AGENT_REVIEW scopes", () => {
    const planningScopes = scopesForStage("PLANNING");
    const reviewScopes = scopesForStage("AGENT_REVIEW");
    assert.equal(planningScopes.includes("git:push"), false);
    assert.equal(reviewScopes.includes("git:push"), false);
    assert.equal(planningScopes.includes("llm"), true);
    assert.equal(reviewScopes.includes("llm"), true);
    assert.equal(planningScopes.includes("mcp"), true);
    assert.equal(reviewScopes.includes("mcp"), true);

    assert.equal(scopesForStage("DEVELOPMENT").includes("git:push"), true);
    assert.equal(scopesForStage("DEVELOPMENT").includes("mcp"), true);
    assert.equal(scopesForStage("VERIFY_COMPONENT", "TEST_WRITER").includes("git:push"), true);
    assert.equal(scopesForStage("VERIFY_COMPONENT", "TEST_WRITER").includes("mcp"), true);
    assert.equal(scopesForStage("VERIFY_COMPONENT", "VERIFY").includes("git:push"), false);
    assert.equal(scopesForStage("VERIFY_COMPONENT", "VERIFY").includes("mcp"), false);
    assert.equal(scopesForStage("COMMAND_GATE").includes("git:push"), false);
    assert.equal(scopesForStage("COMMAND_GATE").includes("mcp"), false);
  });

  it("refuses to mint git:push for PLANNING or AGENT_REVIEW even if explicitly requested", () => {
    assert.throws(
      () =>
        mintRunTokenForStage(
          {
            orgId: ORG_ID,
            runId: "run-1",
            taskId: "task-1",
            projectId: "proj-1",
            stageId: "plan",
            stageKind: "PLANNING",
            allowedBranch: "task/1-a",
            scopes: ["spec", "git:push"],
          },
          TEST_SECRET,
        ),
      (err: unknown) => err instanceof RunTokenError && err.code === "FORBIDDEN_SCOPE",
    );

    assert.throws(
      () =>
        mintRunTokenForStage(
          {
            orgId: ORG_ID,
            runId: "run-2",
            taskId: "task-1",
            projectId: "proj-1",
            stageId: "review",
            stageKind: "AGENT_REVIEW",
            allowedBranch: "task/1-a",
            scopes: ["spec", "git:push"],
          },
          TEST_SECRET,
        ),
      (err: unknown) => err instanceof RunTokenError && err.code === "FORBIDDEN_SCOPE",
    );
  });

  it("requires non-null allowedBranch when minting git:push", () => {
    assert.throws(
      () =>
        mintRunTokenForStage(
          {
            orgId: ORG_ID,
            runId: "run-3",
            taskId: "task-1",
            projectId: "proj-1",
            stageId: "dev",
            stageKind: "DEVELOPMENT",
            allowedBranch: null,
          },
          TEST_SECRET,
        ),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_CLAIMS",
    );

    const token = mintRunTokenForStage(
      {
        orgId: ORG_ID,
        runId: "run-4",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-fix",
      },
      TEST_SECRET,
    );
    const claims = verifyRunToken(token, TEST_SECRET);
    assert.equal(claims.orgId, ORG_ID);
    assert.equal(claims.allowedBranch, "task/1-fix");
    assert.equal(claims.scopes.includes("git:push"), true);
  });

  it("mints least-privilege PREVIEW scopes without git:push, llm, mcp, or artifacts", () => {
    const token = mintRunTokenForStage(
      {
        orgId: ORG_ID,
        runId: "prev-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "preview",
        stageKind: "HUMAN_REVIEW",
        runKind: "PREVIEW",
        allowedBranch: "task/1-fix",
      },
      TEST_SECRET,
    );
    const claims = verifyRunToken(token, TEST_SECRET);
    assert.equal(claims.orgId, ORG_ID);
    assert.deepEqual(claims.scopes, ["spec", "logs", "complete", "control", "git:read", "preview"]);
  });
});

describe("signSandboxToken & verifySandboxToken", () => {
  it("mints and verifies sandbox tokens separately from run tokens", () => {
    const nowSec = 1_700_000_000;
    const sandboxToken = signSandboxToken(
      {
        orgId: ORG_ID,
        sandboxId: "sb-1",
        taskId: "task-1",
        projectId: "proj-1",
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET,
    );

    const claims = verifySandboxToken(sandboxToken, TEST_SECRET, { nowMs: (nowSec + 10) * 1000 });
    assert.equal(claims.kind, "sandbox");
    assert.equal(claims.orgId, ORG_ID);
    assert.equal(claims.sandboxId, "sb-1");
    assert.equal(claims.taskId, "task-1");
    assert.equal(claims.projectId, "proj-1");
    assert.equal(claims.scopes.includes("sandbox:stream"), true);

    assert.throws(
      () => verifyRunToken(sandboxToken, TEST_SECRET, { nowMs: (nowSec + 10) * 1000 }),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_CLAIMS",
    );

    const runToken = signRunToken(
      {
        orgId: ORG_ID,
        runId: "run-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        allowedBranch: "task/1",
        scopes: ["spec"],
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET,
    );
    assert.throws(
      () => verifySandboxToken(runToken, TEST_SECRET, { nowMs: (nowSec + 10) * 1000 }),
      (err: unknown) => err instanceof RunTokenError && err.code === "INVALID_CLAIMS",
    );
  });
});

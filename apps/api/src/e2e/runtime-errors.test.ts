import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { eq } from "drizzle-orm";
import { ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { e2eRuns, organizations, projects } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry, type ProjectRuntime } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { EphemeralE2EService } from "./service.js";

/** Registry whose project lookup always fails with the given error. */
class FailingRegistry extends ProjectRegistry {
  constructor(private readonly failure: Error) {
    super({ fakes: true, env, dbScope: createDbScope(db) });
  }

  override async forProject(): Promise<ProjectRuntime> {
    throw this.failure;
  }
}

describe("EphemeralE2EService project runtime failures", () => {
  const dbScope = createDbScope(db);
  const orgId = randomUUID();
  const projectId = randomUUID();
  const runId = randomUUID();
  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-e2e-errors-test-"));
  const warn = mock.method(console, "warn", () => undefined);

  before(async () => {
    await runMigrations();
    const dek = await defaultTenantVault.generateWrappedDek();
    await db.insert(organizations).values({
      id: orgId,
      slug: `e2e-err-${orgId.slice(0, 8)}`,
      name: "E2E errors",
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
    });
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "api", name: "API" }],
      pipeline: [
        { id: "plan", name: "Plan", kind: "PLANNING" },
        { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        { id: "human", name: "Human", kind: "HUMAN_REVIEW" },
      ],
    });
    const configHash = hashProjectConfig(config);
    await db.insert(projects).values({
      id: projectId,
      orgId,
      slug: `e2e-err-${projectId.slice(0, 8)}`,
      previewSlug: `prev-${projectId.slice(0, 8)}`,
      name: "E2E errors",
      owner: "acme",
      repo: "web",
      defaultBranch: "main",
      config,
      configHash,
    });
    await db.insert(e2eRuns).values({
      id: runId,
      orgId,
      projectId,
      triggerSource: "api",
      ref: "main",
      componentIds: ["api"],
      capture: { video: "off", trace: "off", htmlReport: false },
      specPaths: [],
      status: "RUNNING",
      configHash,
      configSnapshot: config,
      timeoutSec: 900,
    });
  });

  beforeEach(() => warn.mock.resetCalls());

  after(async () => {
    warn.mock.restore();
    await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    fs.rmSync(artifactsDir, { recursive: true, force: true });
    await closeDb();
  });

  function serviceFailingWith(failure: Error): EphemeralE2EService {
    return new EphemeralE2EService(
      createDeps({
        db,
        dbScope,
        vault: defaultTenantVault,
        bus: new EventBus(),
        executionPlane: new FakeExecutionPlane(),
        artifacts: new LocalFsArtifactStore(artifactsDir),
        registry: new FailingRegistry(failure),
        runTokenSecret: "e2e-errors-test-secret",
      }),
    );
  }

  function assertWarnedOnce(purpose: RegExp): void {
    assert.equal(warn.mock.callCount(), 1);
    const args: unknown[] = warn.mock.calls[0]!.arguments;
    assert.equal(args.length, 1, "only a message is logged, never the error object");
    const message = String(args[0]);
    assert.match(message, purpose);
    for (const expected of [orgId, projectId, runId, "vault unavailable"]) {
      assert.ok(message.includes(expected), `log mentions ${expected}`);
    }
    assert.doesNotMatch(message, /hidden-detail/);
  }

  const vaultFailure = () => Object.assign(new Error("vault unavailable"), { detail: "hidden-detail" });

  it("logs an unexpected failure while rebuilding a run spec and still returns null", async () => {
    assert.equal(await serviceFailingWith(vaultFailure()).getRunSpec(runId), null);
    assertWarnedOnce(/run spec rebuild/);
  });

  it("logs an unexpected failure while loading redaction secrets and reports them as unavailable", async () => {
    assert.equal(await serviceFailingWith(vaultFailure()).getSecretsForRun(orgId, projectId, runId), null);
    assertWarnedOnce(/log redaction secrets/);
  });

  it("stays silent when the project no longer exists", async () => {
    const service = serviceFailingWith(new HttpError(404, "Project not found"));
    assert.equal(await service.getRunSpec(runId), null);
    assert.equal(await service.getSecretsForRun(orgId, projectId, runId), null);
    assert.equal(warn.mock.callCount(), 0);
  });

  for (const [label, failure] of [
    ["the project runtime cannot be loaded", vaultFailure()],
    ["the project no longer exists", new HttpError(404, "Project not found")],
  ] as const) {
    it(`accepts logs but withholds their content when ${label}`, async () => {
      const service = serviceFailingWith(failure);
      const live: string[] = [];
      const unsubscribe = service.subscribeLogs(runId, (event) => live.push(JSON.stringify(event)));
      const at = new Date().toISOString();
      await service.onLogs(runId, {
        runId,
        entries: [
          { seq: 0, stream: "stdout", line: "token=raw-secret-value", at },
          { seq: 1, stream: "stderr", source: "raw-secret-source", line: "raw-secret-value again", at },
        ],
      });
      unsubscribe();

      const { lines } = await service.getLogsSnapshot(orgId, runId);
      assert.deepEqual(lines, [
        { seq: 0, stream: "system", line: "[2 log lines withheld: secret redaction is unavailable]", at },
      ]);
      assert.equal(live.length, 1);
      assert.doesNotMatch(live.join(), /raw-secret/);
    });
  }
});

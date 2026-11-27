import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq, inArray } from "drizzle-orm";
import { ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "./artifacts/store.js";
import { closeDb, db, runMigrations } from "./db/index.js";
import { projects, tasks } from "./db/schema.js";
import { describeDatabaseTarget, parseSeedOptions, seedDatabase } from "./seed.js";

describe("parseSeedOptions", () => {
  it("defaults to non-destructive mode when no flags or env overrides are provided", () => {
    assert.deepEqual(parseSeedOptions([], {}), { reset: false });
    assert.deepEqual(parseSeedOptions([], { SDLC_SEED_RESET: "false" }), { reset: false });
    assert.deepEqual(parseSeedOptions([], { SDLC_SEED_RESET: "0" }), { reset: false });
  });

  it("enables reset mode when --reset is passed directly or after pnpm separator", () => {
    assert.deepEqual(parseSeedOptions(["--reset"], {}), { reset: true });
    assert.deepEqual(parseSeedOptions(["--", "--reset"], {}), { reset: true });
  });

  it("enables reset mode when SDLC_SEED_RESET is true or 1", () => {
    assert.deepEqual(parseSeedOptions([], { SDLC_SEED_RESET: "true" }), { reset: true });
    assert.deepEqual(parseSeedOptions([], { SDLC_SEED_RESET: "1" }), { reset: true });
  });
});

describe("describeDatabaseTarget", () => {
  it("strips credentials and prints host:port/database", () => {
    assert.equal(
      describeDatabaseTarget("postgres://sdlc:supersecret@localhost:5959/sdlc"),
      "localhost:5959/sdlc",
    );
    assert.equal(
      describeDatabaseTarget("postgresql://user:pass@db.example.com/sdlc_e2e"),
      "db.example.com:5432/sdlc_e2e",
    );
  });

  it("returns placeholder for malformed connection strings", () => {
    assert.equal(describeDatabaseTarget("not a url"), "<invalid-url>");
  });
});

describe("seedDatabase non-destructive guard", () => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const sdlcSlug = `seed-test-sdlc-${suffix}`;
  const punjabiSlug = `seed-test-punjabi-${suffix}`;
  const customSlug = `seed-test-custom-${suffix}`;
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-seed-test-"));
  const store = new LocalFsArtifactStore(artifactsRoot);

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    await db.delete(projects).where(inArray(projects.slug, [sdlcSlug, punjabiSlug, customSlug]));
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
    await closeDb();
  });

  it("preserves existing projects, configs, and tasks by default and scopes --reset only to seed slugs", async () => {
    const slugs = { sdlc: sdlcSlug, readPunjabi: punjabiSlug };

    // 1. Initial seed creates both seed projects and their 5 sample tasks
    const initial = await seedDatabase({ dbInstance: db, store, reset: false, slugs, quiet: true });
    assert.equal(initial.reset, false);
    assert.deepEqual(initial.createdProjectSlugs, [sdlcSlug, punjabiSlug]);
    assert.equal(initial.deletedTaskCount, 0);
    assert.equal(initial.seededTaskCount, 5);

    const [, punjabiProj] = initial.projects;

    // 2. Customize the seeded project config and add a user task + artifact, plus an unrelated custom project
    const updatedConfig = ProjectConfigV3Schema.parse({
      ...ProjectConfigV3Schema.parse(punjabiProj.config),
      vcs: {
        provider: "github",
        createIssueOnTask: true,
        branchTemplate: "custom/{{id}}",
      },
    });
    const updatedHash = hashProjectConfig(updatedConfig);
    await db
      .update(projects)
      .set({
        name: "Custom Punjabi Override",
        defaultBranch: "develop",
        config: updatedConfig,
        configHash: updatedHash,
      })
      .where(eq(projects.id, punjabiProj.id));

    const [userTaskOnSeed] = await db
      .insert(tasks)
      .values({
        projectId: punjabiProj.id,
        title: "User live task that must survive db:seed",
        description: "Must not be deleted by default seed.",
        stageId: "TODO",
        stageKind: "TODO",
        stageVisit: 1,
        status: "READY",
        rejectCounts: {},
      })
      .returning();

    const [customProject] = await db
      .insert(projects)
      .values({
        slug: customSlug,
        name: "Unrelated User Project",
        owner: "sumrender",
        repo: "unrelated-repo",
        defaultBranch: "main",
        config: updatedConfig,
        configHash: updatedHash,
        maxConcurrentTasks: 2,
      })
      .returning();

    const [customProjectTask] = await db
      .insert(tasks)
      .values({
        projectId: customProject!.id,
        title: "Task on unrelated project",
        description: "Must survive even --reset.",
        stageId: "TODO",
        stageKind: "TODO",
        stageVisit: 1,
        status: "READY",
        rejectCounts: {},
      })
      .returning();

    await store.put(`tasks/${customProjectTask!.id}/runs/keep/run.log`, "keep me", "text/plain");

    // 3. Re-running default seedDatabase (reset=false) preserves everything untouched
    const safeRes = await seedDatabase({ dbInstance: db, store, reset: false, slugs, quiet: true });
    assert.equal(safeRes.reset, false);
    assert.deepEqual(safeRes.createdProjectSlugs, []);
    assert.equal(safeRes.deletedTaskCount, 0);
    assert.equal(safeRes.seededTaskCount, 0);

    const [punjabiAfterSafe] = await db.select().from(projects).where(eq(projects.id, punjabiProj.id));
    assert.equal(punjabiAfterSafe?.name, "Custom Punjabi Override");
    assert.equal(punjabiAfterSafe?.defaultBranch, "develop");
    assert.equal(punjabiAfterSafe?.configHash, updatedHash);

    const [survivingUserTask] = await db.select().from(tasks).where(eq(tasks.id, userTaskOnSeed!.id));
    assert.ok(survivingUserTask, "User task on seeded project must remain intact when reset=false");

    // 4. Running reset=true resets ONLY the seed projects and their tasks, leaving customSlug untouched
    const resetRes = await seedDatabase({ dbInstance: db, store, reset: true, slugs, quiet: true });
    assert.equal(resetRes.reset, true);
    assert.equal(resetRes.deletedTaskCount, 6);
    assert.equal(resetRes.seededTaskCount, 5);

    const [punjabiAfterReset] = await db.select().from(projects).where(eq(projects.id, punjabiProj.id));
    assert.equal(punjabiAfterReset?.name, "Read Punjabi");
    assert.equal(punjabiAfterReset?.defaultBranch, "main");

    const seedTasksAfterReset = await db.select().from(tasks).where(eq(tasks.projectId, punjabiProj.id));
    assert.equal(seedTasksAfterReset.length, 2);

    const [unrelatedTaskAfterReset] = await db.select().from(tasks).where(eq(tasks.id, customProjectTask!.id));
    assert.ok(unrelatedTaskAfterReset, "Non-seed project task must survive --reset");
    const customArtifact = await store.getStream(`tasks/${customProjectTask!.id}/runs/keep/run.log`);
    assert.ok(customArtifact, "Non-seed project artifacts must survive --reset");
    customArtifact.stream.destroy();
  });
});

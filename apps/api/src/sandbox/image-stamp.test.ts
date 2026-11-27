import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { checkRuntimeImage, getRuntimeStamp } from "./image-stamp.js";

const tempDirs: string[] = [];

function makeFakeRepo(): { root: string; expectedSha: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-stamp-test-"));
  tempDirs.push(root);
  const sandboxDir = path.join(root, "sandbox");
  fs.mkdirSync(sandboxDir, { recursive: true });
  const df = "FROM alpine:3.21\nLABEL sdlc.runtime=\"true\"\n";
  const bs = "#!/bin/sh\necho hi\n";
  fs.writeFileSync(path.join(sandboxDir, "Dockerfile.runtime"), df, "utf8");
  fs.writeFileSync(path.join(sandboxDir, "bootstrap.sh"), bs, "utf8");
  const expectedSha = createHash("sha256").update(df).update("\n---\n").update(bs).digest("hex");
  return { root, expectedSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("image-stamp (checkRuntimeImage & getRuntimeStamp)", () => {
  it("hashes Dockerfile.runtime + separator + bootstrap.sh deterministically", () => {
    const { root, expectedSha } = makeFakeRepo();
    assert.equal(getRuntimeStamp(root), expectedSha);
  });

  it("returns ok when sdlc.runtime=true and sdlc.dockerfile-sha matches", async () => {
    const { root, expectedSha } = makeFakeRepo();
    const res = await checkRuntimeImage(
      "sdlc-ai-runtime:local",
      "docker",
      async () => ({ exitCode: 0, stdout: `${expectedSha}|true\n`, stderr: "", timedOut: false }),
      { startDir: root },
    );
    assert.deepEqual(res, { ok: true, warning: null });
  });

  it("warns when image is missing locally, lacks sdlc.runtime=true, or has a stale sha", async () => {
    const { root } = makeFakeRepo();

    const missing = await checkRuntimeImage(
      "sdlc-ai-runtime:local",
      "docker",
      async () => ({ exitCode: 1, stdout: "", stderr: "No such image", timedOut: false }),
      { startDir: root },
    );
    assert.equal(missing.ok, false);
    assert.match(missing.warning ?? "", /not present locally/);

    const noLabel = await checkRuntimeImage(
      "sdlc-ai-runtime:local",
      "docker",
      async () => ({ exitCode: 0, stdout: "abc|<no value>\n", stderr: "", timedOut: false }),
      { startDir: root },
    );
    assert.equal(noLabel.ok, false);
    assert.match(noLabel.warning ?? "", /sdlc\.runtime/);

    const stale = await checkRuntimeImage(
      "sdlc-ai-runtime:local",
      "docker",
      async () => ({ exitCode: 0, stdout: `${"0".repeat(64)}|true\n`, stderr: "", timedOut: false }),
      { startDir: root },
    );
    assert.equal(stale.ok, false);
    assert.match(stale.warning ?? "", /stale/);
  });
});

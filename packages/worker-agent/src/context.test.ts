import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ComponentSchema } from "@sdlc-ai/shared";
import { loadContextText } from "./context.js";

describe("loadContextText", () => {
  it("caps each file at 3KB and total context files at 12KB, blocks traversal, and appends integrations", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-ctx-test-"));
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(base, "outside.txt"), "TOP_SECRET_OUTSIDE", "utf8");

    try {
      fs.writeFileSync(path.join(repo, "AGENTS.md"), "A".repeat(4000), "utf8");
      for (let i = 1; i <= 5; i += 1) {
        fs.writeFileSync(path.join(repo, `doc${i}.md`), `${i}`.repeat(3000), "utf8");
      }

      const comp = ComponentSchema.parse({
        id: "api",
        name: "API",
        integrations: [{ name: "Stripe", notes: "Uses test mode webhooks on /hooks/stripe" }],
      });

      const out = await loadContextText(
        repo,
        [
          "../outside.txt",
          "/etc/passwd",
          "AGENTS.md",
          "doc1.md",
          "doc2.md",
          "doc3.md",
          "doc4.md",
          "doc5.md",
        ],
        [comp],
      );

      assert.equal(out.includes("TOP_SECRET_OUTSIDE"), false);
      assert.equal(out.includes("/etc/passwd"), false);
      assert.equal(out.includes("### AGENTS.md"), true);
      assert.equal(out.includes("[truncated]"), true);
      // AGENTS.md (3072) + doc1 (3000) + doc2 (3000) + doc3 (3000) = 12072; doc4 gets <= 216 bytes; doc5 skipped
      assert.equal(out.includes("### doc4.md"), true);
      assert.equal(out.includes("### doc5.md"), false);
      assert.equal(out.includes("Stripe"), true);
      assert.equal(out.includes("Uses test mode webhooks on /hooks/stripe"), true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

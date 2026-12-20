import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { HttpError } from "../errors.js";
import type { ArtifactStore, GetArtifactStreamResult, PutArtifactResult } from "../ports.js";
import {
  SCRIPTABLE_MIME_TYPES,
  sanitizeContentType,
  sanitizeDownloadFilename,
  sanitizeRelativeReportPath,
  streamArtifactResponse,
  streamReportFileResponse,
} from "./artifact-response.js";

const ORG_ID = "11111111-1111-4111-8111-111111111111";

interface StoredObject {
  body: string;
  contentType?: string;
}

class MemoryArtifactStore implements ArtifactStore {
  readonly requested: string[] = [];
  constructor(private readonly objects: Record<string, StoredObject>) {}

  async put(key: string, body: Buffer | Uint8Array | string, contentType: string): Promise<PutArtifactResult> {
    const text = typeof body === "string" ? body : Buffer.from(body).toString("utf8");
    this.objects[key] = { body: text, contentType };
    return { storageKey: key, sizeBytes: Buffer.byteLength(text), contentType };
  }

  async getStream(key: string): Promise<GetArtifactStreamResult> {
    this.requested.push(key);
    const obj = this.objects[key];
    if (!obj) throw new HttpError(404, `Artifact "${key}" not found`);
    const result: GetArtifactStreamResult = {
      stream: Readable.from([Buffer.from(obj.body)]),
      sizeBytes: Buffer.byteLength(obj.body),
    };
    if (obj.contentType !== undefined) result.contentType = obj.contentType;
    return result;
  }

  async deletePrefix(): Promise<void> {}
}

function appWithErrors(): Hono {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  return app;
}

describe("sanitizeContentType", () => {
  it("strips control characters and falls back when empty", () => {
    assert.equal(sanitizeContentType("text/plain\r\nX-Evil: 1", "x/y"), "text/plainX-Evil: 1");
    assert.equal(sanitizeContentType("  ", "application/octet-stream"), "application/octet-stream");
    assert.equal(sanitizeContentType(null, "image/png"), "image/png");
    assert.equal(sanitizeContentType(undefined, "image/png"), "image/png");
  });
});

describe("sanitizeDownloadFilename", () => {
  it("keeps only the trailing path segment", () => {
    assert.equal(sanitizeDownloadFilename("../../etc/passwd"), "passwd");
    assert.equal(sanitizeDownloadFilename("C:\\dir\\report.html"), "report.html");
  });

  it("removes quotes, semicolons and control characters", () => {
    assert.equal(sanitizeDownloadFilename('a"b\';c`d\r\n.txt'), "abcd.txt");
  });

  it("falls back to 'artifact' when nothing usable remains", () => {
    assert.equal(sanitizeDownloadFilename('"";'), "artifact");
    assert.equal(sanitizeDownloadFilename("dir/"), "artifact");
  });
});

describe("sanitizeRelativeReportPath", () => {
  it("normalises empty and dot segments", () => {
    assert.equal(sanitizeRelativeReportPath("data/./x//y.png"), "data/x/y.png");
  });

  for (const bad of ["", "/abs/path", "a\\b", "a\0b", "../secret", "a/../../b", ".", "./"]) {
    it(`rejects ${JSON.stringify(bad)} with 403`, () => {
      assert.throws(
        () => sanitizeRelativeReportPath(bad),
        (err: unknown) => err instanceof HttpError && err.status === 403,
      );
    });
  }
});

describe("streamArtifactResponse", () => {
  it("neutralises scriptable MIME types with sandbox CSP, nosniff and attachment disposition", async () => {
    const store = new MemoryArtifactStore({
      [`orgs/${ORG_ID}/a/evil.html`]: { body: "<script>1</script>", contentType: "text/html; charset=utf-8" },
    });
    const app = appWithErrors();
    app.get("/", (c) =>
      streamArtifactResponse(c, store, ORG_ID, { name: 'x/ev"il;.html', storageKey: "a/evil.html" }),
    );
    const res = await app.request("/");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="evil.html"');
    assert.equal(res.headers.get("content-length"), String(Buffer.byteLength("<script>1</script>")));
    assert.equal(await res.text(), "<script>1</script>");
  });

  it("serves non-scriptable types inline unless download=1", async () => {
    const store = new MemoryArtifactStore({
      [`orgs/${ORG_ID}/a/shot.png`]: { body: "png" },
    });
    const app = appWithErrors();
    app.get("/", (c) =>
      streamArtifactResponse(c, store, ORG_ID, { name: "shot.png", storageKey: "a/shot.png", contentType: null }),
    );
    const inline = await app.request("/");
    assert.equal(inline.headers.get("content-type"), "image/png");
    assert.equal(inline.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(inline.headers.get("x-content-type-options"), "nosniff");
    assert.equal(inline.headers.get("content-disposition"), null);

    const download = await app.request("/?download=1");
    assert.equal(download.headers.get("content-disposition"), 'attachment; filename="shot.png"');
  });

  it("treats every scriptable MIME type as an attachment", async () => {
    for (const mime of SCRIPTABLE_MIME_TYPES) {
      const store = new MemoryArtifactStore({ [`orgs/${ORG_ID}/k`]: { body: "x", contentType: mime } });
      const app = appWithErrors();
      app.get("/", (c) => streamArtifactResponse(c, store, ORG_ID, { name: "f", storageKey: "k" }));
      const res = await app.request("/");
      assert.equal(res.headers.get("content-disposition"), 'attachment; filename="f"', mime);
    }
  });
});

describe("streamReportFileResponse", () => {
  it("probes the playwright-report key first, then the run root", async () => {
    const store = new MemoryArtifactStore({
      [`orgs/${ORG_ID}/runs/r1/index.html`]: { body: "<html></html>" },
    });
    const app = appWithErrors();
    app.get("/:filePath{.+}", (c) =>
      streamReportFileResponse(c, store, ORG_ID, "runs/r1", c.req.param("filePath")),
    );
    const res = await app.request("/index.html");
    assert.equal(res.status, 200);
    assert.deepEqual(store.requested, [
      `orgs/${ORG_ID}/runs/r1/playwright-report/index.html`,
      `orgs/${ORG_ID}/runs/r1/index.html`,
    ]);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(res.headers.get("content-security-policy"), "sandbox allow-scripts");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-disposition"), null);
  });

  it("returns 404 when no candidate exists and 403 on traversal", async () => {
    const store = new MemoryArtifactStore({});
    const app = appWithErrors();
    app.get("/", (c) => streamReportFileResponse(c, store, ORG_ID, "runs/r1", c.req.query("p") ?? ""));
    assert.equal((await app.request("/?p=missing.html")).status, 404);
    assert.equal((await app.request("/?p=..%2Fother%2Fx")).status, 403);
    assert.equal(store.requested.length, 2);
  });
});

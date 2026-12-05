import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { HttpError } from "../errors.js";
import type { ArtifactStore, GetArtifactStreamResult, PutArtifactResult } from "../ports.js";

export type { ArtifactStore, GetArtifactStreamResult, PutArtifactResult };

export const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
  ".js": "text/javascript",
  ".css": "text/css",
  ".log": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".diff": "text/plain; charset=utf-8",
};

export const PLAYWRIGHT_REPORT_DIR = "playwright-report";

export function isPlaywrightReportAttachment(name: string): boolean {
  const segments = name.split("/");
  const reportIndex = segments.lastIndexOf(PLAYWRIGHT_REPORT_DIR);
  return reportIndex !== -1 && segments[reportIndex + 1] === "data" && segments.length > reportIndex + 2;
}

const META_DIR = ".meta";
const TMP_DIR = ".tmp";

interface StoredMetadata {
  contentType: string;
  sizeBytes: number;
}

function validateAndNormalizeKey(rawKey: string, allowTrailingSlash = false): string {
  if (typeof rawKey !== "string" || rawKey.length === 0 || rawKey.includes("\0")) {
    throw new HttpError(403, "Invalid artifact key");
  }
  if (rawKey.startsWith("/") || rawKey.startsWith("\\") || /^[A-Za-z]:/.test(rawKey) || rawKey.includes("\\")) {
    throw new HttpError(403, "Artifact key must be a relative POSIX path");
  }

  const trimmed = allowTrailingSlash ? rawKey.replace(/\/+$/, "") : rawKey;
  if (trimmed.length === 0) {
    throw new HttpError(403, "Artifact key must not be empty");
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new HttpError(403, `Unsafe artifact key segment in "${rawKey}"`);
    }
  }
  if (segments[0] === META_DIR || segments[0] === TMP_DIR) {
    throw new HttpError(403, `Reserved artifact key prefix "${segments[0]}"`);
  }

  return segments.join("/");
}

function resolveContainedPath(root: string, relativeKey: string): string {
  const resolved = path.resolve(root, relativeKey);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new HttpError(403, "Artifact path outside store root");
  }
  return resolved;
}

async function writeFileAtomic(targetPath: string, tmpRoot: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.mkdir(tmpRoot, { recursive: true });
  const tmpPath = path.join(tmpRoot, `${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } finally {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

export class LocalFsArtifactStore implements ArtifactStore {
  readonly root: string;
  private readonly metaRoot: string;
  private readonly tmpRoot: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.metaRoot = path.join(this.root, META_DIR);
    this.tmpRoot = path.join(this.root, TMP_DIR);
  }

  private resolveLocations(rawKey: string): { key: string; filePath: string; metaPath: string } {
    const key = validateAndNormalizeKey(rawKey, false);
    const filePath = resolveContainedPath(this.root, key);
    const metaPath = resolveContainedPath(this.metaRoot, `${key}.json`);
    return { key, filePath, metaPath };
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType: string,
  ): Promise<PutArtifactResult> {
    const { key: normalizedKey, filePath, metaPath } = this.resolveLocations(key);
    const buffer =
      typeof body === "string"
        ? Buffer.from(body, "utf8")
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(body.buffer, body.byteOffset, body.byteLength);

    await writeFileAtomic(filePath, this.tmpRoot, buffer);

    const meta: StoredMetadata = {
      contentType: contentType || "application/octet-stream",
      sizeBytes: buffer.byteLength,
    };
    await writeFileAtomic(metaPath, this.tmpRoot, JSON.stringify(meta));

    return {
      storageKey: normalizedKey,
      sizeBytes: buffer.byteLength,
      contentType: meta.contentType,
    };
  }

  async getStream(key: string): Promise<GetArtifactStreamResult> {
    const { key: normalizedKey, filePath, metaPath } = this.resolveLocations(key);
    const stat = await fs.stat(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        throw new HttpError(404, `Artifact "${normalizedKey}" not found`);
      }
      throw err;
    });

    if (!stat.isFile()) {
      throw new HttpError(404, `Artifact "${normalizedKey}" is not a file`);
    }

    let contentType: string | undefined;
    const sizeBytes: number = stat.size;

    const rawMeta = await fs.readFile(metaPath, "utf8").catch(() => null);
    if (rawMeta) {
      try {
        const parsed: unknown = JSON.parse(rawMeta);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const ct = (parsed as Record<string, unknown>).contentType;
          if (typeof ct === "string" && ct.length > 0) {
            contentType = ct;
          }
        }
      } catch {
        // Ignore malformed metadata and fall back to extension + stat.size.
      }
    }

    if (!contentType) {
      const ext = path.extname(filePath).toLowerCase();
      contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    }

    return {
      stream: createReadStream(filePath),
      contentType,
      sizeBytes,
    };
  }

  async deletePrefix(prefix: string): Promise<void> {
    const cleanPrefix = validateAndNormalizeKey(prefix, true);
    const directoryOnly = prefix.endsWith("/");
    const targetPath = resolveContainedPath(this.root, cleanPrefix);
    const metaDirPath = resolveContainedPath(this.metaRoot, cleanPrefix);

    if (directoryOnly) {
      const stat = await fs.stat(targetPath).catch(() => null);
      if (stat?.isDirectory()) {
        await fs.rm(targetPath, { recursive: true, force: true });
      }
      const metaStat = await fs.stat(metaDirPath).catch(() => null);
      if (metaStat?.isDirectory()) {
        await fs.rm(metaDirPath, { recursive: true, force: true });
      }
      return;
    }

    // Segment-boundary deletion: deletes exact key `cleanPrefix` (and its `.meta/<key>.json`)
    // and any subtree under `cleanPrefix/`, never sibling keys like `task-10/...` for `task-1`.
    await fs.rm(targetPath, { recursive: true, force: true });
    await fs.rm(metaDirPath, { recursive: true, force: true });
    const metaFilePath = resolveContainedPath(this.metaRoot, `${cleanPrefix}.json`);
    await fs.rm(metaFilePath, { force: true });
  }
}

/** Minimal injectable S3 surface so unit tests need no AWS mocking library. */
export interface S3ClientLike {
  send<T>(command: unknown): Promise<T>;
}

export interface S3ArtifactStoreOptions {
  bucket: string;
  region?: string;
  prefix?: string;
  client?: S3ClientLike;
}

const S3_DELETE_BATCH_SIZE = 1_000;

interface S3ErrorLike {
  name?: string;
  $metadata?: { httpStatusCode?: number };
}

interface GetObjectResultLike {
  Body?: unknown;
  ContentType?: string;
  ContentLength?: number;
}

interface ListObjectsResultLike {
  Contents?: Array<{ Key?: string }>;
  IsTruncated?: boolean;
  NextContinuationToken?: string;
}

interface DeleteObjectsResultLike {
  Errors?: Array<{ Key?: string; Code?: string; Message?: string }>;
}

function isS3NotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const typed = err as S3ErrorLike;
  return (
    typed.name === "NoSuchKey" ||
    typed.name === "NotFound" ||
    typed.$metadata?.httpStatusCode === 404
  );
}

function isWebReadableStream(value: unknown): value is WebReadableStream<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getReader?: unknown }).getReader === "function"
  );
}

export class S3ArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly region?: string;
  readonly prefix?: string;
  private readonly client: S3ClientLike;

  constructor(options: S3ArtifactStoreOptions) {
    this.bucket = options.bucket;
    this.region = options.region;
    this.prefix = options.prefix ? options.prefix.replace(/^\/+|\/+$/g, "") || undefined : undefined;
    this.client =
      options.client ?? (new S3Client({ region: options.region }) as unknown as S3ClientLike);
  }

  private fullKey(normalizedKey: string): string {
    return this.prefix ? `${this.prefix}/${normalizedKey}` : normalizedKey;
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType: string,
  ): Promise<PutArtifactResult> {
    const normalizedKey = validateAndNormalizeKey(key, false);
    const buffer =
      typeof body === "string"
        ? Buffer.from(body, "utf8")
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(body.buffer, body.byteOffset, body.byteLength);

    const effectiveContentType = contentType || "application/octet-stream";
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.fullKey(normalizedKey),
        Body: buffer,
        ContentType: effectiveContentType,
      }),
    );

    return {
      storageKey: normalizedKey,
      sizeBytes: buffer.byteLength,
      contentType: effectiveContentType,
    };
  }

  async getStream(key: string): Promise<GetArtifactStreamResult> {
    const normalizedKey = validateAndNormalizeKey(key, false);
    let result: GetObjectResultLike;
    try {
      result = await this.client.send<GetObjectResultLike>(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.fullKey(normalizedKey) }),
      );
    } catch (err) {
      if (isS3NotFound(err)) {
        throw new HttpError(404, `Artifact "${normalizedKey}" not found`);
      }
      throw err;
    }

    const body = result.Body;
    if (!body) {
      throw new HttpError(404, `Artifact "${normalizedKey}" has no content`);
    }

    const stream: NodeJS.ReadableStream = isWebReadableStream(body)
      ? Readable.fromWeb(body)
      : (body as NodeJS.ReadableStream);

    return {
      stream,
      contentType: result.ContentType,
      sizeBytes: result.ContentLength,
    };
  }

  async deletePrefix(prefix: string): Promise<void> {
    const cleanPrefix = validateAndNormalizeKey(prefix, true);
    const directoryOnly = prefix.endsWith("/");
    const fullCleanPrefix = this.fullKey(cleanPrefix);

    const matches = (key: string): boolean =>
      directoryOnly
        ? key.startsWith(`${fullCleanPrefix}/`)
        : key === fullCleanPrefix || key.startsWith(`${fullCleanPrefix}/`);

    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await this.client.send<ListObjectsResultLike>(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: fullCleanPrefix,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
      );
      for (const entry of page.Contents ?? []) {
        if (entry.Key && matches(entry.Key)) keys.push(entry.Key);
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);

    for (let offset = 0; offset < keys.length; offset += S3_DELETE_BATCH_SIZE) {
      const batch = keys.slice(offset, offset + S3_DELETE_BATCH_SIZE);
      if (batch.length === 0) continue;
      const res = await this.client.send<DeleteObjectsResultLike>(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((key) => ({ Key: key })), Quiet: true },
        }),
      );
      if (res.Errors && res.Errors.length > 0) {
        const detail = res.Errors.map((e) => `${e.Key ?? "?"}: ${e.Code ?? e.Message ?? "error"}`).join("; ");
        throw new Error(`S3 DeleteObjects failed for ${detail}`);
      }
    }
  }
}

export type ArtifactStoreFactoryConfig =
  | { kind: "fs"; dir: string }
  | { kind: "s3"; bucket: string; region?: string; prefix?: string };

const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Organization-scoped wrapper around an `ArtifactStore` that enforces tenant key
 * isolation under `orgs/<orgId>/` and blocks cross-tenant or traversal keys.
 */
export class TenantArtifactStore implements ArtifactStore {
  readonly orgId: string;
  private readonly inner: ArtifactStore;
  private readonly orgPrefix: string;

  constructor(inner: ArtifactStore, orgId: string) {
    if (!ORG_UUID_RE.test(orgId)) {
      throw new HttpError(400, "Invalid organization ID");
    }
    this.inner = inner;
    this.orgId = orgId;
    this.orgPrefix = `orgs/${orgId}`;
  }

  static forOrg(inner: ArtifactStore, orgId: string): TenantArtifactStore {
    return new TenantArtifactStore(inner, orgId);
  }

  private scopeKey(rawKey: string, allowTrailingSlash: boolean): string {
    const clean = validateAndNormalizeKey(rawKey, allowTrailingSlash);
    const segments = clean.split("/");
    if (segments.some((seg) => seg === META_DIR || seg === TMP_DIR)) {
      throw new HttpError(403, `Reserved artifact key segment in "${rawKey}"`);
    }

    if (clean === "orgs") {
      throw new HttpError(403, "Cross-tenant artifact access forbidden");
    }

    const suffix = allowTrailingSlash && rawKey.endsWith("/") ? "/" : "";
    if (clean.startsWith("orgs/")) {
      if (clean === this.orgPrefix) {
        if (!allowTrailingSlash) {
          throw new HttpError(403, "Invalid tenant artifact key");
        }
        return `${clean}${suffix}`;
      }
      if (!clean.startsWith(`${this.orgPrefix}/`)) {
        throw new HttpError(403, "Cross-tenant artifact access forbidden");
      }
      return `${clean}${suffix}`;
    }

    return `${this.orgPrefix}/${clean}${suffix}`;
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType: string,
  ): Promise<PutArtifactResult> {
    const tenantKey = this.scopeKey(key, false);
    const res = await this.inner.put(tenantKey, body, contentType);
    return {
      ...res,
      storageKey: tenantKey,
    };
  }

  async getStream(key: string): Promise<GetArtifactStreamResult> {
    const tenantKey = this.scopeKey(key, false);
    return this.inner.getStream(tenantKey);
  }

  async deletePrefix(prefix: string): Promise<void> {
    const tenantPrefix = this.scopeKey(prefix, true);
    return this.inner.deletePrefix(tenantPrefix);
  }
}

export function createArtifactStore(config: ArtifactStoreFactoryConfig): ArtifactStore {
  if (config.kind === "s3") {
    return new S3ArtifactStore({
      bucket: config.bucket,
      region: config.region,
      prefix: config.prefix,
    });
  }
  return new LocalFsArtifactStore(config.dir);
}

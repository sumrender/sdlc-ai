import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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

export interface S3ArtifactStoreOptions {
  bucket: string;
  region?: string;
  prefix?: string;
}

/**
 * AWS S3 ArtifactStore placeholder/contract for Phase 7 ECS deployment.
 * Keeps Phase 3 zero-dependency while preserving the factory boundary.
 */
export class S3ArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly region?: string;
  readonly prefix?: string;

  constructor(options: S3ArtifactStoreOptions) {
    this.bucket = options.bucket;
    this.region = options.region;
    this.prefix = options.prefix;
  }

  async put(): Promise<PutArtifactResult> {
    throw new Error("S3ArtifactStore is not implemented yet (Phase 7)");
  }

  async getStream(): Promise<GetArtifactStreamResult> {
    throw new Error("S3ArtifactStore is not implemented yet (Phase 7)");
  }

  async deletePrefix(): Promise<void> {
    throw new Error("S3ArtifactStore is not implemented yet (Phase 7)");
  }
}

export type ArtifactStoreFactoryConfig =
  | { kind: "fs"; dir: string }
  | { kind: "s3"; bucket: string; region?: string; prefix?: string };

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

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { env } from "../env.js";
import { HttpError } from "../errors.js";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEK_FORMAT_PREFIX = "kek_v1";

// Deterministic dev-only key used only when fake fallback is explicitly enabled and SECRETS_ENCRYPTION_KEY is unset.
const FAKE_DEV_KEY = createHash("sha256").update("sdlc-ai-fakes-dev-key").digest();
let warnedFakeKey = false;

export function parseEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === KEY_BYTES && b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return b64;
  }
  throw new Error("SECRETS_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or 44-char base64)");
}

export function formatSecretHint(plaintext: string): string {
  return plaintext.length >= 6 ? `••••${plaintext.slice(-4)}` : "••••";
}

/** Key Encryption Key provider used by `TenantVault` to wrap/unwrap per-organization DEKs. */
export interface KekProvider {
  wrapDek(dek: Buffer): Promise<string>;
  unwrapDek(wrappedDek: string): Promise<Buffer>;
  /**
   * Like `unwrapDek`, but also reports whether the DEK was wrapped under a non-current KEK and
   * must be re-wrapped (`wrapDek`) and persisted before that old KEK is retired.
   */
  unwrapDekWithStatus?(wrappedDek: string): Promise<UnwrappedDek>;
  validateConfigured(): void;
}

export interface UnwrappedDek {
  dek: Buffer;
  needsRewrap: boolean;
}

export interface EnvKekProviderOptions {
  key?: string;
  previousKey?: string;
  allowFakeFallback?: boolean;
}

/**
 * Environment-backed KEK provider using AES-256-GCM (`kek_v1:<iv>:<tag>:<ct>`).
 * Supports zero-downtime KEK rotation via `previousKey`: DEKs still wrapped under the previous key
 * unwrap with `needsRewrap: true` so `TenantVault` can re-wrap them under the current key. Every DEK
 * must be re-wrapped (see `TenantVault.rewrapStaleDeks`) before `previousKey` is dropped or replaced
 * by a further rotation.
 */
export class EnvKekProvider implements KekProvider {
  private readonly rawKey?: string;
  private readonly rawPreviousKey?: string;
  private readonly allowFakeFallback: boolean;

  constructor(options: EnvKekProviderOptions = {}) {
    this.rawKey = options.key;
    this.rawPreviousKey = options.previousKey;
    this.allowFakeFallback = options.allowFakeFallback ?? false;
  }

  private primaryKey(): Buffer {
    if (this.rawKey !== undefined && this.rawKey.trim() !== "") {
      return parseEncryptionKey(this.rawKey);
    }
    if (this.allowFakeFallback) {
      if (!warnedFakeKey) {
        warnedFakeKey = true;
        console.warn("[secrets] SECRETS_ENCRYPTION_KEY not set; using ephemeral fake-mode KEK");
      }
      return FAKE_DEV_KEY;
    }
    throw new HttpError(
      500,
      "SECRETS_ENCRYPTION_KEY is not configured. Generate a 32-byte key (openssl rand -hex 32) and set it in .env.",
    );
  }

  private previousKey(): Buffer | null {
    if (this.rawPreviousKey === undefined || this.rawPreviousKey.trim() === "") {
      return null;
    }
    return parseEncryptionKey(this.rawPreviousKey);
  }

  validateConfigured(): void {
    this.primaryKey();
    this.previousKey();
  }

  async wrapDek(dek: Buffer): Promise<string> {
    if (dek.length !== KEY_BYTES) {
      throw new Error(`DEK must be ${KEY_BYTES} bytes, received ${dek.length}`);
    }
    const key = this.primaryKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${KEK_FORMAT_PREFIX}:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
  }

  async unwrapDek(wrappedDek: string): Promise<Buffer> {
    return (await this.unwrapDekWithStatus(wrappedDek)).dek;
  }

  async unwrapDekWithStatus(wrappedDek: string): Promise<UnwrappedDek> {
    const parts = wrappedDek.split(":");
    if (parts.length !== 4 || parts[0] !== KEK_FORMAT_PREFIX) {
      throw new Error("Malformed wrapped DEK payload");
    }
    const iv = Buffer.from(parts[1]!, "base64");
    const tag = Buffer.from(parts[2]!, "base64");
    const data = Buffer.from(parts[3]!, "base64");
    if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
      throw new Error("Malformed wrapped DEK payload");
    }

    const keys = [this.primaryKey()];
    const prev = this.previousKey();
    if (prev) keys.push(prev);

    let lastErr: unknown;
    for (const [index, key] of keys.entries()) {
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        const dek = Buffer.concat([decipher.update(data), decipher.final()]);
        if (dek.length !== KEY_BYTES) {
          throw new Error(`Unwrapped DEK must be ${KEY_BYTES} bytes, received ${dek.length}`);
        }
        // Index 0 is the current KEK; anything else is a retired key.
        return { dek, needsRewrap: index > 0 };
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(`Could not unwrap DEK: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }
}

export const defaultKekProvider = new EnvKekProvider({
  key: env.SECRETS_ENCRYPTION_KEY,
  previousKey: env.SECRETS_ENCRYPTION_KEY_PREVIOUS,
  allowFakeFallback: env.SDLC_FAKES && env.AUTH_MODE === "dev",
});

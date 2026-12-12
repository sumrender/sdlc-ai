import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { organizations } from "../db/schema.js";
import type { DbExecutor } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { defaultKekProvider, formatSecretHint, type KekProvider } from "./secrets.js";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const DEK_BYTES = 32;
const SECRET_FORMAT_PREFIX = "v1";
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

export type SecretScope = "org" | `project:${string}`;

export interface EncryptedSecretPayload {
  ciphertext: string;
  hint: string;
  dekVersion: number;
}

export interface RewrappedDek {
  orgId: string;
  dekVersion: number;
  /** Wrapped DEK as currently stored (under the previous KEK); used as a compare-and-swap guard. */
  previousEncryptedDek: string;
  /** The same DEK wrapped under the current KEK. */
  encryptedDek: string;
}

/**
 * Persists a re-wrapped DEK. Must run on its own privileged (system-scope) connection: tenant
 * transactions run as `sdlc_app`, which has no UPDATE privilege on `organizations`.
 * Resolves `true` when the stored row was updated.
 */
export type RewrappedDekPersister = (input: RewrappedDek) => Promise<boolean>;

export interface TenantVaultOptions {
  cacheTtlMs?: number;
  now?: () => number;
  /**
   * When set, a DEK that unwraps with the previous KEK is lazily re-wrapped under the current KEK
   * and handed to this persister in the background (never blocking or failing the caller).
   */
  persistRewrappedDek?: RewrappedDekPersister;
}

/** Compare-and-swap update of `organizations.encrypted_dek`; `executor` must be system-scoped. */
export async function persistRewrappedDek(executor: DbExecutor, input: RewrappedDek): Promise<boolean> {
  const updated = await executor
    .update(organizations)
    .set({ encryptedDek: input.encryptedDek })
    .where(
      and(
        eq(organizations.id, input.orgId),
        eq(organizations.dekVersion, input.dekVersion),
        eq(organizations.encryptedDek, input.previousEncryptedDek),
      ),
    )
    .returning({ id: organizations.id });
  return updated.length > 0;
}

interface CachedDekEntry {
  dekVersion: number;
  dek: Buffer;
  expiresAtMs: number;
}

function buildSecretAad(orgId: string, scope: SecretScope, secretName: string): Buffer {
  return Buffer.from(`${SECRET_FORMAT_PREFIX}:${orgId}:${scope}:${secretName}`, "utf8");
}

function parseCiphertextEnvelope(ciphertext: string): {
  dekVersion: number;
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
} {
  const parts = ciphertext.split(":");
  if (parts.length !== 5 || parts[0] !== SECRET_FORMAT_PREFIX) {
    throw new Error("Malformed encrypted secret payload");
  }
  const dekVersionStr = parts[1]!;
  if (!POSITIVE_INT_RE.test(dekVersionStr)) {
    throw new Error("Malformed encrypted secret payload: invalid DEK version");
  }
  const dekVersion = Number(dekVersionStr);
  if (!Number.isSafeInteger(dekVersion) || dekVersion <= 0) {
    throw new Error("Malformed encrypted secret payload: invalid DEK version");
  }
  const iv = Buffer.from(parts[2]!, "base64");
  const tag = Buffer.from(parts[3]!, "base64");
  const data = Buffer.from(parts[4]!, "base64");
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
    throw new Error("Malformed encrypted secret payload");
  }
  return { dekVersion, iv, tag, data };
}

/**
 * Envelope-encrypted per-organization secret vault.
 *
 * Each organization owns an AES-256 data encryption key (`organizations.encrypted_dek`),
 * wrapped by a `KekProvider`. Individual secrets in `org_secrets` and `project_secrets`
 * are encrypted with that DEK and bound via AES-GCM AAD to `(orgId, scope, secretName)`.
 */
export class TenantVault {
  private readonly dekCache = new Map<string, CachedDekEntry>();
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly rewrapPersister?: RewrappedDekPersister;
  private readonly pendingRewraps = new Map<string, Promise<void>>();

  constructor(
    private readonly kekProvider: KekProvider,
    options: TenantVaultOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.rewrapPersister = options.persistRewrappedDek;
  }

  /** Resolves once all in-flight background DEK re-wraps have finished (used by tests and shutdown). */
  async whenRewrapsSettled(): Promise<void> {
    await Promise.all([...this.pendingRewraps.values()]);
  }

  /**
   * Re-wraps every organization DEK that is still wrapped under the previous KEK. Run this (with a
   * system-scope executor) after rotating `SECRETS_ENCRYPTION_KEY`, and before the previous key is
   * removed or rotated again: lazy re-wrapping only reaches organizations that are actively used.
   */
  async rewrapStaleDeks(executor: DbExecutor): Promise<{ scanned: number; rewrapped: number; failed: string[] }> {
    const rows = await executor
      .select({
        id: organizations.id,
        encryptedDek: organizations.encryptedDek,
        dekVersion: organizations.dekVersion,
      })
      .from(organizations);

    let rewrapped = 0;
    const failed: string[] = [];
    for (const row of rows) {
      try {
        const { dek, needsRewrap } = await this.unwrapWithStatus(row.encryptedDek);
        if (!needsRewrap) continue;
        const encryptedDek = await this.kekProvider.wrapDek(dek);
        const updated = await persistRewrappedDek(executor, {
          orgId: row.id,
          dekVersion: row.dekVersion,
          previousEncryptedDek: row.encryptedDek,
          encryptedDek,
        });
        if (updated) rewrapped += 1;
      } catch {
        failed.push(row.id);
      }
    }
    return { scanned: rows.length, rewrapped, failed };
  }

  private async unwrapWithStatus(encryptedDek: string): Promise<{ dek: Buffer; needsRewrap: boolean }> {
    if (this.kekProvider.unwrapDekWithStatus) {
      return this.kekProvider.unwrapDekWithStatus(encryptedDek);
    }
    return { dek: await this.kekProvider.unwrapDek(encryptedDek), needsRewrap: false };
  }

  private scheduleRewrap(orgId: string, dekVersion: number, previousEncryptedDek: string, dek: Buffer): void {
    const persist = this.rewrapPersister;
    if (!persist || this.pendingRewraps.has(orgId)) return;
    const work = (async () => {
      try {
        const encryptedDek = await this.kekProvider.wrapDek(dek);
        await persist({ orgId, dekVersion, previousEncryptedDek, encryptedDek });
      } catch (err) {
        console.warn(
          `[vault] could not re-wrap DEK for organization ${orgId} under the current KEK: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        this.pendingRewraps.delete(orgId);
      }
    })();
    this.pendingRewraps.set(orgId, work);
  }

  validateConfigured(): void {
    this.kekProvider.validateConfigured();
  }

  async generateWrappedDek(): Promise<{ encryptedDek: string; dekVersion: number }> {
    const dek = randomBytes(DEK_BYTES);
    const encryptedDek = await this.kekProvider.wrapDek(dek);
    return { encryptedDek, dekVersion: 1 };
  }

  async getOrgDek(
    orgId: string,
    executor: DbExecutor,
    expectedDekVersion?: number,
  ): Promise<{ dek: Buffer; dekVersion: number }> {
    const cached = this.getCachedDek(orgId, expectedDekVersion);
    if (cached) {
      return cached;
    }

    const [row] = await executor
      .select({
        encryptedDek: organizations.encryptedDek,
        dekVersion: organizations.dekVersion,
      })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);

    return this.unwrapAndCacheRow(orgId, row, expectedDekVersion);
  }

  async encryptSecret(
    orgId: string,
    scope: SecretScope,
    secretName: string,
    plaintext: string,
    tx: DbExecutor,
  ): Promise<EncryptedSecretPayload> {
    // Acquire a transaction-scoped shared advisory lock so secret writes serialize against
    // exclusive DEK rotation without requiring UPDATE privilege on `organizations` under `sdlc_app`.
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`org-dek:${orgId}`}))`);
    const [row] = await tx
      .select({
        encryptedDek: organizations.encryptedDek,
        dekVersion: organizations.dekVersion,
      })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);

    const { dek, dekVersion } = await this.resolveDekFromLockedRow(orgId, row);

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, dek, iv);
    cipher.setAAD(buildSecretAad(orgId, scope, secretName));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      ciphertext: `${SECRET_FORMAT_PREFIX}:${dekVersion}:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`,
      hint: formatSecretHint(plaintext),
      dekVersion,
    };
  }

  async decryptSecret(
    orgId: string,
    scope: SecretScope,
    secretName: string,
    ciphertext: string,
    tx: DbExecutor,
  ): Promise<string> {
    const { dekVersion, iv, tag, data } = parseCiphertextEnvelope(ciphertext);
    const { dek } = await this.getOrgDek(orgId, tx, dekVersion);

    const decipher = createDecipheriv(ALGORITHM, dek, iv);
    decipher.setAAD(buildSecretAad(orgId, scope, secretName));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  }

  invalidateOrg(orgId: string): void {
    this.dekCache.delete(orgId);
  }

  private getCachedDek(orgId: string, expectedDekVersion?: number): { dek: Buffer; dekVersion: number } | null {
    const cached = this.dekCache.get(orgId);
    if (!cached) return null;
    if (this.now() >= cached.expiresAtMs) {
      this.dekCache.delete(orgId);
      return null;
    }
    if (expectedDekVersion !== undefined && cached.dekVersion !== expectedDekVersion) {
      return null;
    }
    return { dek: cached.dek, dekVersion: cached.dekVersion };
  }

  private async resolveDekFromLockedRow(
    orgId: string,
    row: { encryptedDek: string; dekVersion: number } | undefined,
  ): Promise<{ dek: Buffer; dekVersion: number }> {
    if (!row) {
      throw new HttpError(404, `Organization not found: ${orgId}`);
    }
    const cached = this.getCachedDek(orgId, row.dekVersion);
    if (cached) {
      return cached;
    }
    return this.unwrapAndCacheRow(orgId, row, row.dekVersion);
  }

  private async unwrapAndCacheRow(
    orgId: string,
    row: { encryptedDek: string; dekVersion: number } | undefined,
    expectedDekVersion?: number,
  ): Promise<{ dek: Buffer; dekVersion: number }> {
    if (!row) {
      throw new HttpError(404, `Organization not found: ${orgId}`);
    }
    if (!row.encryptedDek) {
      throw new HttpError(500, `Organization ${orgId} does not have an encrypted DEK`);
    }
    if (expectedDekVersion !== undefined && row.dekVersion !== expectedDekVersion) {
      throw new Error(
        `DEK version mismatch for organization ${orgId}: expected v${expectedDekVersion}, found v${row.dekVersion}`,
      );
    }

    const { dek, needsRewrap } = await this.unwrapWithStatus(row.encryptedDek);
    if (needsRewrap) {
      this.scheduleRewrap(orgId, row.dekVersion, row.encryptedDek, dek);
    }
    this.dekCache.set(orgId, {
      dekVersion: row.dekVersion,
      dek,
      expiresAtMs: this.now() + this.cacheTtlMs,
    });
    return { dek, dekVersion: row.dekVersion };
  }
}

export const defaultTenantVault = new TenantVault(defaultKekProvider, {
  // Lazily imported so the vault stays importable without a database (and to avoid an import cycle).
  persistRewrappedDek: async (input) => {
    const [{ db }, { createDbScope }] = await Promise.all([import("../db/index.js"), import("../db/tenant.js")]);
    return createDbScope(db)
      .system()
      .transaction((tx) => persistRewrappedDek(tx, input));
  },
});

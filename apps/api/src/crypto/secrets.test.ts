import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";
const { EnvKekProvider, formatSecretHint, parseEncryptionKey } = await import("./secrets.js");

const HEX_KEY_A = randomBytes(32).toString("hex");
const BASE64_KEY_B = randomBytes(32).toString("base64");

describe("parseEncryptionKey & formatSecretHint", () => {
  it("accepts 64-char hex and 32-byte base64 keys and rejects invalid ones", () => {
    assert.equal(parseEncryptionKey(HEX_KEY_A).length, 32);
    assert.equal(parseEncryptionKey(BASE64_KEY_B).length, 32);
    assert.throws(() => parseEncryptionKey("too-short"), /32-byte key/);
    assert.throws(() => parseEncryptionKey("z".repeat(64)), /32-byte key/);
  });

  it("masks secrets without leaking full short values", () => {
    assert.equal(formatSecretHint("ghp_12345678abcd"), "••••abcd");
    assert.equal(formatSecretHint("short"), "••••");
  });
});

describe("EnvKekProvider", () => {
  it("validates configuration eagerly at boot", () => {
    assert.doesNotThrow(() => new EnvKekProvider({ key: HEX_KEY_A }).validateConfigured());
    assert.doesNotThrow(() => new EnvKekProvider({ key: HEX_KEY_A, previousKey: BASE64_KEY_B }).validateConfigured());
    assert.doesNotThrow(() => new EnvKekProvider({ allowFakeFallback: true }).validateConfigured());

    assert.throws(() => new EnvKekProvider({ allowFakeFallback: false }).validateConfigured(), /SECRETS_ENCRYPTION_KEY is not configured/);
    assert.throws(() => new EnvKekProvider({ key: "invalid", allowFakeFallback: true }).validateConfigured(), /32-byte key/);
    assert.throws(() => new EnvKekProvider({ key: HEX_KEY_A, previousKey: "invalid" }).validateConfigured(), /32-byte key/);
  });

  it("wraps and unwraps 32-byte DEKs with kek_v1 format and random IVs", async () => {
    const kek = new EnvKekProvider({ key: HEX_KEY_A });
    const dek = randomBytes(32);

    const wrapped1 = await kek.wrapDek(dek);
    const wrapped2 = await kek.wrapDek(dek);

    assert.ok(wrapped1.startsWith("kek_v1:"));
    assert.equal(wrapped1.split(":").length, 4);
    assert.notEqual(wrapped1, wrapped2);

    const unwrapped1 = await kek.unwrapDek(wrapped1);
    const unwrapped2 = await kek.unwrapDek(wrapped2);
    assert.deepEqual(unwrapped1, dek);
    assert.deepEqual(unwrapped2, dek);
  });

  it("rejects non-32-byte DEKs when wrapping", async () => {
    const kek = new EnvKekProvider({ key: HEX_KEY_A });
    await assert.rejects(() => kek.wrapDek(randomBytes(16)), /32 bytes/);
    await assert.rejects(() => kek.wrapDek(randomBytes(64)), /32 bytes/);
  });

  it("detects tampered wrapped DEK payloads or malformed formats", async () => {
    const kek = new EnvKekProvider({ key: HEX_KEY_A });
    const wrapped = await kek.wrapDek(randomBytes(32));
    const parts = wrapped.split(":");
    const corrupted = `${parts[0]}:${parts[1]}:${parts[2]}:${Buffer.from("tampered-dek-bytes").toString("base64")}`;

    await assert.rejects(() => kek.unwrapDek(corrupted), /Could not unwrap DEK/);
    await assert.rejects(() => kek.unwrapDek("v1:abc:def:ghi"), /Malformed/);
    await assert.rejects(() => kek.unwrapDek("kek_v1:bad:bad:bad"), /Malformed/);
  });

  it("supports zero-downtime KEK rotation via previousKey", async () => {
    const oldKek = new EnvKekProvider({ key: HEX_KEY_A });
    const dek = randomBytes(32);
    const wrappedWithOld = await oldKek.wrapDek(dek);

    const rotatedKek = new EnvKekProvider({ key: BASE64_KEY_B, previousKey: HEX_KEY_A });
    assert.deepEqual(await rotatedKek.unwrapDek(wrappedWithOld), dek);

    const wrappedWithNew = await rotatedKek.wrapDek(dek);
    assert.deepEqual(await rotatedKek.unwrapDek(wrappedWithNew), dek);

    const onlyNewKek = new EnvKekProvider({ key: BASE64_KEY_B });
    await assert.rejects(() => onlyNewKek.unwrapDek(wrappedWithOld), /Could not unwrap DEK/);
    assert.deepEqual(await onlyNewKek.unwrapDek(wrappedWithNew), dek);
  });

  it("fails loudly when no KEK is configured and allowFakeFallback is false", async () => {
    const unconfigured = new EnvKekProvider({ allowFakeFallback: false });
    await assert.rejects(
      () => unconfigured.wrapDek(randomBytes(32)),
      /SECRETS_ENCRYPTION_KEY is not configured/,
    );
  });

  it("allows ephemeral fallback only when allowFakeFallback is enabled", async () => {
    const fakeKek = new EnvKekProvider({ allowFakeFallback: true });
    const dek = randomBytes(32);
    const wrapped = await fakeKek.wrapDek(dek);
    assert.deepEqual(await fakeKek.unwrapDek(wrapped), dek);
  });
});

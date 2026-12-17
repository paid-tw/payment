import crypto from "node:crypto";

/**
 * PAYUNi envelope crypto, per the 加解密 section of the PAYUNi API docs and the
 * official SDKs:
 *
 * - `EncryptInfo` = hex( base64(AES-256-GCM ciphertext) + ":::" + base64(GCM tag) ),
 *   with `HashKey` (32 bytes) as the key and `HashIV` (16 bytes) as the IV. The
 *   IV is fixed per merchant by the protocol, not chosen per message.
 * - `HashInfo` = SHA-256(HashKey + EncryptInfo + HashIV), upper-case hex.
 *
 * The plaintext is a query string (`MerID=...&MerTradeNo=...`).
 */

const GCM_TAG_BYTES = 16;
const HASH_KEY_BYTES = 32;
const HASH_IV_BYTES = 16;

export function payuniEncrypt(plain: string, hashKey: string, hashIv: string): string {
  const cipher = crypto.createCipheriv("aes-256-gcm", key(hashKey), iv(hashIv));
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const combined = `${encrypted.toString("base64")}:::${cipher.getAuthTag().toString("base64")}`;
  return Buffer.from(combined, "utf8").toString("hex");
}

/**
 * Decrypt an `EncryptInfo`. Throws when the input is not even-length hex, lacks
 * the single `:::`-separated tag, carries a tag that is not 16 bytes, or fails
 * GCM authentication (tampered, or a different key).
 */
export function payuniDecrypt(encryptInfo: string, hashKey: string, hashIv: string): string {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(encryptInfo)) {
    throw new Error("EncryptInfo is not a hex string");
  }
  const parts = Buffer.from(encryptInfo, "hex").toString("utf8").split(":::");
  const [encryptedBase64, tagBase64] = parts;
  if (parts.length !== 2 || !encryptedBase64 || !tagBase64) {
    throw new Error("invalid_encrypted_format");
  }
  const tag = Buffer.from(tagBase64, "base64");
  // Node accepts truncated GCM tags; a short tag would weaken authentication.
  if (tag.length !== GCM_TAG_BYTES) {
    throw new Error("invalid_auth_tag_length");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(hashKey), iv(hashIv), {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedBase64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function payuniHashInfo(encryptInfo: string, hashKey: string, hashIv: string): string {
  return crypto
    .createHash("sha256")
    .update(`${hashKey.trim()}${encryptInfo}${hashIv.trim()}`)
    .digest("hex")
    .toUpperCase();
}

/** Constant-time check of a `HashInfo` against its `EncryptInfo`. */
export function verifyPayuniHashInfo(
  encryptInfo: string,
  hashInfo: unknown,
  hashKey: string,
  hashIv: string,
): boolean {
  if (typeof hashInfo !== "string" || !hashInfo) return false;
  const expected = Buffer.from(payuniHashInfo(encryptInfo, hashKey, hashIv), "utf8");
  const actual = Buffer.from(hashInfo.toUpperCase(), "utf8");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/** The outer form fields PAYUNi expects for a request: MerID, Version, EncryptInfo, HashInfo. */
export function payuniEnvelope(
  merchantId: string,
  version: string,
  fields: Record<string, string | number | undefined>,
  hashKey: string,
  hashIv: string,
): { MerID: string; Version: string; EncryptInfo: string; HashInfo: string } {
  const encryptInfo = payuniEncrypt(buildQuery(fields), hashKey, hashIv);
  return {
    MerID: merchantId,
    Version: version,
    EncryptInfo: encryptInfo,
    HashInfo: payuniHashInfo(encryptInfo, hashKey, hashIv),
  };
}

/** Query-string the plaintext fields, dropping `undefined`; order is kept. */
export function buildQuery(fields: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) params.append(name, String(value));
  }
  return params.toString();
}

function key(hashKey: string): Buffer {
  const buf = Buffer.from(hashKey.trim(), "utf8");
  if (buf.length !== HASH_KEY_BYTES) {
    throw new Error("invalid_hash_key_length");
  }
  return buf;
}

function iv(hashIv: string): Buffer {
  const buf = Buffer.from(hashIv.trim(), "utf8");
  if (buf.length !== HASH_IV_BYTES) {
    throw new Error("invalid_hash_iv_length");
  }
  return buf;
}

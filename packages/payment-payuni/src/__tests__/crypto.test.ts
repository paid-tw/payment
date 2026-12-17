import { describe, expect, it } from "vitest";
import {
  buildQuery,
  payuniDecrypt,
  payuniEnvelope,
  payuniEncrypt,
  payuniHashInfo,
  verifyPayuniHashInfo,
} from "../crypto.js";

/**
 * Golden vector from the 加解密 sample in the PAYUNi API docs (Node.js):
 * HashKey/HashIV below, plaintext = query string of
 * { MerID: "AAA", MerTradeNO: "BBB", Prod: "商品說明" }.
 */
const KEY = "12345678901234567890123456789012";
const IV = "1234567890123456";
const PLAIN = "MerID=AAA&MerTradeNO=BBB&Prod=%E5%95%86%E5%93%81%E8%AA%AA%E6%98%8E";
const ENCRYPT_INFO =
  "47396636346f66735853533167396942344f587a3775696b34732b596e70452b675270564f73536b7753446c6a4d77526d4e374256514173672b6c78616d4533504d475152642b362f4530626f446e4f6356533969756c743a3a3a4b5961342f4635456965743069385a784b6277704a413d3d";
const HASH_INFO = "E97180D78C8378D64A188D292938B9D2717034F292B626019B01DF160AEFC0B7";

describe("PAYUNi crypto — official sample", () => {
  it("encrypts to the documented EncryptInfo", () => {
    expect(payuniEncrypt(PLAIN, KEY, IV)).toBe(ENCRYPT_INFO);
  });

  it("decrypts the documented EncryptInfo", () => {
    expect(payuniDecrypt(ENCRYPT_INFO, KEY, IV)).toBe(PLAIN);
  });

  it("hashes to the documented HashInfo, and verifies it in either case", () => {
    expect(payuniHashInfo(ENCRYPT_INFO, KEY, IV)).toBe(HASH_INFO);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, HASH_INFO, KEY, IV)).toBe(true);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, HASH_INFO.toLowerCase(), KEY, IV)).toBe(true);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, "0".repeat(64), KEY, IV)).toBe(false);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, undefined, KEY, IV)).toBe(false);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, 12345, KEY, IV)).toBe(false);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, "ABC", KEY, IV)).toBe(false);
  });

  it("trims whitespace around HashKey and HashIV consistently across encrypt, decrypt, and hash", () => {
    expect(payuniEncrypt(PLAIN, `  ${KEY} `, `\n${IV}\t`)).toBe(ENCRYPT_INFO);
    expect(payuniDecrypt(ENCRYPT_INFO, ` ${KEY}\n`, ` ${IV} `)).toBe(PLAIN);
    expect(payuniHashInfo(ENCRYPT_INFO, ` ${KEY} `, ` ${IV} `)).toBe(HASH_INFO);
    expect(verifyPayuniHashInfo(ENCRYPT_INFO, HASH_INFO, ` ${KEY} `, ` ${IV} `)).toBe(true);
  });

  it("builds query strings dropping undefined and wraps outer envelopes", () => {
    expect(buildQuery({ MerID: "AAA", Skip: undefined, TradeAmt: 100 })).toBe(
      "MerID=AAA&TradeAmt=100",
    );
    const env = payuniEnvelope(
      "AAA",
      "2.0",
      { MerID: "AAA", MerTradeNO: "BBB", Prod: "商品說明" },
      KEY,
      IV,
    );
    expect(env).toEqual({
      MerID: "AAA",
      Version: "2.0",
      EncryptInfo: ENCRYPT_INFO,
      HashInfo: HASH_INFO,
    });
  });
});

describe("PAYUNi crypto — rejects what it cannot authenticate", () => {
  it("throws on a flipped ciphertext byte", () => {
    const flipped =
      ENCRYPT_INFO.slice(0, 10) + (ENCRYPT_INFO[10] === "4" ? "5" : "4") + ENCRYPT_INFO.slice(11);
    expect(() => payuniDecrypt(flipped, KEY, IV)).toThrow();
  });

  it("throws under a different key", () => {
    expect(() => payuniDecrypt(ENCRYPT_INFO, "x".repeat(32), IV)).toThrow();
  });

  it("throws on input that is not even-length hex, lacks :::, or has extra :::", () => {
    expect(() => payuniDecrypt("zz", KEY, IV)).toThrow(/hex/);
    expect(() => payuniDecrypt("abc", KEY, IV)).toThrow(/hex/);
    expect(() => payuniDecrypt(Buffer.from("abc", "utf8").toString("hex"), KEY, IV)).toThrow(
      /invalid_encrypted_format/,
    );
    expect(() => payuniDecrypt(Buffer.from("a:::b:::c", "utf8").toString("hex"), KEY, IV)).toThrow(
      /invalid_encrypted_format/,
    );
  });

  it("throws on a truncated GCM tag instead of accepting it", () => {
    const [data, tag] = Buffer.from(ENCRYPT_INFO, "hex").toString("utf8").split(":::");
    const short = Buffer.from(tag ?? "", "base64")
      .subarray(0, 8)
      .toString("base64");
    const truncated = Buffer.from(`${data}:::${short}`, "utf8").toString("hex");
    expect(() => payuniDecrypt(truncated, KEY, IV)).toThrow(/invalid_auth_tag_length/);
  });

  it("throws when HashKey is not 32 bytes or HashIV is not 16 bytes", () => {
    expect(() => payuniEncrypt(PLAIN, "short-key", IV)).toThrow(/invalid_hash_key_length/);
    expect(() => payuniDecrypt(ENCRYPT_INFO, "short-key", IV)).toThrow(/invalid_hash_key_length/);
    expect(() => payuniEncrypt(PLAIN, KEY, "short-iv-12b")).toThrow(/invalid_hash_iv_length/);
    expect(() => payuniDecrypt(ENCRYPT_INFO, KEY, "short-iv-12b")).toThrow(
      /invalid_hash_iv_length/,
    );
  });
});

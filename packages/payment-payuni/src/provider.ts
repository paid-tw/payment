import crypto from "node:crypto";
import {
  assertSupports,
  type Capability,
  PaymentError,
  type PaymentErrorCode,
  type GetPaymentRequest,
  type NormalizedPaymentData,
  type PaymentProvider,
  type ProviderRuntimeConfig,
} from "@paid-tw/payment";

const PAYUNI_ORIGINS = {
  sandbox: "https://sandbox-api.payuni.com.tw",
  production: "https://api.payuni.com.tw",
} as const;

const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>(["GET_PAYMENT"]);

/**
 * PAYUNi (統一金流) adapter. Credentials + host live on the instance; `baseUrl`
 * (or the sandbox flag) selects the gateway origin so tests can point it at an
 * MSW mock. Only trade-query is implemented today — create/refund are declared
 * unsupported and reject with a normalized {@link PaymentError}.
 */
export function createPayuniProvider(config: ProviderRuntimeConfig): PaymentProvider {
  const origin = (
    config.baseUrl ?? (config.sandbox ? PAYUNI_ORIGINS.sandbox : PAYUNI_ORIGINS.production)
  ).replace(/\/+$/, "");

  return {
    name: "payuni",
    capabilities: CAPABILITIES,

    async createPayment() {
      assertSupports("payuni", CAPABILITIES, "CREATE_PAYMENT");
      throw new PaymentError("UNSUPPORTED", "PAYUNi createPayment 尚未實作", "payuni");
    },

    async refundPayment() {
      assertSupports("payuni", CAPABILITIES, "REFUND_PAYMENT");
      throw new PaymentError("UNSUPPORTED", "PAYUNi refundPayment 尚未實作", "payuni");
    },

    async getPayment(input: GetPaymentRequest): Promise<NormalizedPaymentData> {
      assertSupports("payuni", CAPABILITIES, "GET_PAYMENT");
      const { merchantId, hashKey, hashIv } = requireCredentials(config);
      // Snapshot request identifiers before await so post-response correlation
      // stays immune if the caller mutates `input` while fetch is in flight.
      const sentMerTradeNo = input.merTradeNo || undefined;
      const sentTradeNo = input.tradeNo || undefined;
      if (!sentMerTradeNo && !sentTradeNo) {
        throw new PaymentError("VALIDATION", "PAYUNi 查詢需要提供 MerTradeNo 或 TradeNo", "payuni");
      }
      if (sentMerTradeNo && sentTradeNo) {
        throw new PaymentError(
          "VALIDATION",
          "PAYUNi 查詢請擇一提供 MerTradeNo 或 TradeNo，不可同時送入",
          "payuni",
        );
      }

      const sentTimestamp = nextQueryTimestamp(merchantId, sentMerTradeNo, sentTradeNo);
      const queryContext: PayuniQueryContext = {
        merchantId,
        merTradeNo: sentMerTradeNo,
        tradeNo: sentTradeNo,
        timestamp: sentTimestamp,
      };
      const params = new URLSearchParams({
        MerID: merchantId,
        Timestamp: sentTimestamp,
      });
      if (sentMerTradeNo) params.set("MerTradeNo", sentMerTradeNo);
      if (sentTradeNo) params.set("TradeNo", sentTradeNo);

      const encryptInfo = encrypt(params.toString(), hashKey, hashIv);
      const hashInfo = generateHashInfo(encryptInfo, hashKey, hashIv);

      let response: Response;
      try {
        response = await fetch(`${origin}/api/trade/query`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "payuni",
          },
          body: new URLSearchParams({
            MerID: merchantId,
            Version: "2.0",
            EncryptInfo: encryptInfo,
            HashInfo: hashInfo,
          }),
        });
      } catch (err) {
        throw new PaymentError("NETWORK", "PAYUNi query 連線失敗", "payuni", { cause: err });
      }

      if (!response.ok) {
        throw new PaymentError(
          "PROVIDER",
          `PAYUNi query failed: ${response.status} ${response.statusText}`,
          "payuni",
          { rawCode: String(response.status) },
        );
      }

      const text = await response.text();
      if (process.env.PAID_DEBUG === "1") {
        console.error("[payuni] status:", response.status);
        console.error("[payuni] response:", text);
      }
      let result: PayuniQueryResponse;
      try {
        const body: unknown = JSON.parse(text);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new Error("expected JSON object");
        }
        result = body as PayuniQueryResponse;
      } catch (err) {
        throw new PaymentError("PROVIDER", "PAYUNi 回應格式無效（非 JSON）", "payuni", {
          raw: text,
          cause: err,
        });
      }

      // The outer Status is not signed; only the EncryptInfo payload is (GCM tag
      // + HashInfo). Conclusions about the order come from the verified payload.
      if (typeof result.EncryptInfo !== "string" || !result.EncryptInfo) {
        if (result.Status === "QUERY03001") {
          // A "not found" nobody signed. The sandbox sends QUERY03001 with an
          // encrypted payload, so a bare one cannot be confirmed.
          throw new PaymentError(
            "PROVIDER",
            "PAYUNi 回應查無訂單（QUERY03001）但沒有可驗證的加密內容，無法確認",
            "payuni",
            {
              rawCode: result.Status,
              rawMessage: result.Message || PAYUNI_QUERY_ERRORS.QUERY03001,
              raw: result,
            },
          );
        }
        if (result.Status && result.Status !== "SUCCESS") {
          throw queryStatusError(result.Status, result.Message, result);
        }
        throw new PaymentError("PROVIDER", "PAYUNi 回應缺少可解析資料", "payuni", { raw: result });
      }

      if (!verifyHashInfo(result.EncryptInfo, result.HashInfo, hashKey, hashIv)) {
        throw new PaymentError("AUTH", "PAYUNi 回應 HashInfo 驗證失敗", "payuni", {
          rawCode: result.Status,
          raw: result,
        });
      }

      const decrypted = tryDecrypt(result.EncryptInfo, hashKey, hashIv);
      if (decrypted.error !== undefined) {
        throw new PaymentError("PROVIDER", `PAYUNi 回應解密失敗: ${decrypted.error}`, "payuni", {
          raw: result,
        });
      }
      if (process.env.PAID_DEBUG === "1") {
        console.error("[payuni] decrypted:", decrypted.value);
      }

      const parsed = parseDecryptedPayload(decrypted.value);
      if (Object.keys(parsed).length === 0) {
        throw new PaymentError("PROVIDER", "PAYUNi 回應缺少可解析資料", "payuni", { raw: result });
      }
      // The decrypted Status wins over the outer one. Without it, only an outer
      // SUCCESS backed by authenticated order data matching this query is accepted.
      const status =
        asString(parsed.Status) ??
        (result.Status === "SUCCESS" && hasAuthenticatedOrderData(parsed, queryContext)
          ? "SUCCESS"
          : "");
      if (!status) {
        throw new PaymentError(
          "PROVIDER",
          "PAYUNi 回應的加密內容沒有 Status，無法確認查詢結果",
          "payuni",
          { rawCode: result.Status, raw: result },
        );
      }
      if (status === "QUERY03001" && !matchesNotFoundRequest(parsed, queryContext)) {
        throw new PaymentError(
          "PROVIDER",
          "PAYUNi 回應查無訂單（QUERY03001）但無法核對請求識別資訊，無法確認",
          "payuni",
          {
            rawCode: status,
            rawMessage: (asString(parsed.Message) || undefined) ?? PAYUNI_QUERY_ERRORS[status],
            raw: result,
          },
        );
      }
      if (status !== "SUCCESS") {
        throw queryStatusError(status, asString(parsed.Message), result);
      }
      if (!matchesQueryResult(parsed, queryContext)) {
        throw new PaymentError(
          "PROVIDER",
          "PAYUNi 回應的訂單資料與查詢請求不符，無法確認",
          "payuni",
          {
            rawCode: result.Status,
            raw: result,
          },
        );
      }
      return normalizeQueryResult(parsed);
    },
  };
}

type PayuniQueryContext = {
  merchantId: string;
  merTradeNo?: string;
  tradeNo?: string;
  timestamp: string;
};

function matchesQueryResult(
  parsed: Record<string, unknown>,
  queryContext: PayuniQueryContext,
): boolean {
  const parsedMerId = asString(parsed.MerID);
  if (parsedMerId !== undefined && parsedMerId !== queryContext.merchantId) return false;
  const first = extractFirstResult(parsed);
  const resultMerId = asString(first?.MerID);
  if (resultMerId !== undefined && resultMerId !== queryContext.merchantId) return false;
  if (parsedMerId === undefined && resultMerId === undefined) return false;
  if (queryContext.merTradeNo && asString(first?.MerTradeNo) !== queryContext.merTradeNo) {
    return false;
  }
  if (queryContext.tradeNo && asString(first?.TradeNo) !== queryContext.tradeNo) {
    return false;
  }
  return true;
}

function hasAuthenticatedOrderData(
  parsed: Record<string, unknown>,
  queryContext: PayuniQueryContext,
): boolean {
  if (!matchesQueryResult(parsed, queryContext)) return false;
  const first = extractFirstResult(parsed);
  return Boolean(asString(first?.TradeStatus));
}

const MAX_TRACKED_QUERY_TIMESTAMPS = 1024;
const lastQueryTimestampSec = new Map<string, number>();

/**
 * Guarantee strictly increasing per-order integer-second timestamps across
 * provider instances so two queries within the same wall-clock second cannot
 * accept a replayed `QUERY03001` envelope.
 */
function nextQueryTimestamp(
  merchantId: string,
  merTradeNo: string | undefined,
  tradeNo: string | undefined,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const key = `${merchantId}\0${merTradeNo ?? ""}\0${tradeNo ?? ""}`;
  const prev = lastQueryTimestampSec.get(key);
  const next = prev !== undefined && prev >= nowSec ? prev + 1 : nowSec;
  lastQueryTimestampSec.delete(key);
  lastQueryTimestampSec.set(key, next);
  if (lastQueryTimestampSec.size > MAX_TRACKED_QUERY_TIMESTAMPS) {
    const oldest = lastQueryTimestampSec.keys().next().value;
    if (oldest !== undefined) lastQueryTimestampSec.delete(oldest);
  }
  return String(next);
}

function matchesNotFoundRequest(
  parsed: Record<string, unknown>,
  queryContext: PayuniQueryContext,
): boolean {
  if (asString(parsed.MerID) !== queryContext.merchantId) return false;
  const parsedMerTradeNo = asString(parsed.MerTradeNo);
  const parsedTradeNo = asString(parsed.TradeNo);
  if (queryContext.merTradeNo) {
    if (parsedMerTradeNo !== queryContext.merTradeNo) return false;
  } else if (parsedMerTradeNo !== undefined) {
    return false;
  }
  if (queryContext.tradeNo) {
    if (parsedTradeNo !== queryContext.tradeNo) return false;
  } else if (parsedTradeNo !== undefined) {
    return false;
  }
  return asString(parsed.Timestamp) === queryContext.timestamp;
}

function requireCredentials(config: ProviderRuntimeConfig) {
  const merchantId = config.merchantId?.trim();
  const hashKey = config.hashKey?.trim();
  const hashIv = config.hashIv?.trim();
  if (!merchantId || !hashKey || !hashIv) {
    throw new PaymentError("AUTH", "缺少 PAYUNi 憑證（MerchantID / HashKey / HashIV）", "payuni");
  }
  return { merchantId, hashKey, hashIv };
}

function queryStatusError(status: string, message: string | undefined, raw: unknown) {
  const rawMessage = (message || undefined) ?? PAYUNI_QUERY_ERRORS[status] ?? "未知錯誤";
  return new PaymentError(mapQueryStatusToCode(status), `${status}: ${rawMessage}`, "payuni", {
    rawCode: status,
    rawMessage,
    raw,
  });
}

/** Map a PAYUNi `QUERYxxxxx` / gateway `DEF01xxx` status onto a stable {@link PaymentErrorCode}. */
function mapQueryStatusToCode(status: string): PaymentErrorCode {
  switch (status) {
    case "QUERY01002": // 資料 HASH 比對不符合
    case "QUERY01005": // 查無符合商店資料
    case "DEF01005": // 查無符合商店資料（實測沙盒／正式區回傳碼）
    case "DEF01007": // Hash 比對不符合（實測沙盒回傳碼）
      return "AUTH";
    case "QUERY01003": // 資料解密失敗
    case "QUERY01004": // 解密資料不存在
    case "DEF01002": // 資料解密失敗（實測沙盒回傳碼）
      return "PROVIDER";
    case "QUERY03001": // 查無符合訂單資料
      return "NOT_FOUND";
    default:
      // QUERY01001 / QUERY02xxx 皆為請求參數層級錯誤
      return status.startsWith("QUERY01") || status.startsWith("QUERY02")
        ? "VALIDATION"
        : "PROVIDER";
  }
}

function encrypt(data: string, hashKey: string, hashIv: string): string {
  const key = Buffer.from(hashKey, "utf8");
  const iv = Buffer.from(hashIv, "utf8");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = `${encrypted.toString("base64")}:::${tag.toString("base64")}`;
  return Buffer.from(combined, "utf8").toString("hex");
}

function generateHashInfo(encryptInfo: string, hashKey: string, hashIv: string): string {
  return crypto
    .createHash("sha256")
    .update(`${hashKey}${encryptInfo}${hashIv}`)
    .digest("hex")
    .toUpperCase();
}

/** Constant-time check of a response's HashInfo against its EncryptInfo. */
function verifyHashInfo(
  encryptInfo: string,
  hashInfo: unknown,
  hashKey: string,
  hashIv: string,
): boolean {
  if (typeof hashInfo !== "string" || !hashInfo) return false;
  const expected = Buffer.from(generateHashInfo(encryptInfo, hashKey, hashIv), "utf8");
  const actual = Buffer.from(hashInfo.toUpperCase(), "utf8");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function tryDecrypt(
  encryptedHex: string,
  hashKey: string,
  hashIv: string,
): { value: string; error?: undefined } | { value?: undefined; error: string } {
  try {
    const raw = Buffer.from(encryptedHex, "hex").toString("utf8");
    const [encryptedBase64, tagBase64] = raw.split(":::");
    if (!encryptedBase64 || !tagBase64) {
      return { error: "invalid_encrypted_format" };
    }
    const key = Buffer.from(hashKey, "utf8");
    const iv = Buffer.from(hashIv, "utf8");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(Buffer.from(tagBase64, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedBase64, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return { value: decrypted };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "decrypt_failed" };
  }
}

type PayuniQueryResponse = {
  Status?: string;
  Message?: string;
  EncryptInfo?: string;
  HashInfo?: string;
  Version?: string;
  [key: string]: unknown;
};

type PayuniQueryResult = Record<string, unknown>;

/**
 * PAYUNi's decrypted payload comes in three observed shapes: a JSON object, a
 * querystring, or a querystring with flattened `Result[0][Field]` keys. This
 * normalizes all three into `{ Result: [...] }`.
 */
function parseDecryptedPayload(input: string): Record<string, unknown> {
  const trimmed = input.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // fall through to querystring parse
    }
  }

  const params = new URLSearchParams(trimmed);
  const obj: Record<string, unknown> = {};
  for (const [key, value] of params.entries()) {
    obj[key] = key === "Result" ? (tryParseJson(value) ?? value) : value;
  }

  const result0 = extractFromFlatKeys(obj);
  if (Object.keys(result0).length) {
    obj.Result = [result0];
  }
  return obj;
}

function tryParseJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function normalizeQueryResult(parsed: Record<string, unknown>): NormalizedPaymentData {
  const result = extractFirstResult(parsed);
  return {
    status: mapTradeStatus(asString(result?.TradeStatus)),
    method: mapPaymentType(asString(result?.PaymentType), asString(result?.AuthType)),
    amount: asNumber(result?.TradeAmt),
    paidAt: asString(result?.PaymentDay),
    tradeNo: asString(result?.TradeNo),
    merTradeNo: asString(result?.MerTradeNo),
    raw: result,
  };
}

function extractFirstResult(parsed: Record<string, unknown>): PayuniQueryResult | undefined {
  const result = parsed.Result;
  if (Array.isArray(result)) {
    return result[0] as PayuniQueryResult | undefined;
  }
  if (result && typeof result === "object") {
    return result as PayuniQueryResult;
  }
  const flat = extractFromFlatKeys(parsed);
  return Object.keys(flat).length ? flat : (parsed as PayuniQueryResult);
}

function extractFromFlatKeys(parsed: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const re = /^Result\[(\d+)\]\[(.+)\]$/;
  for (const [key, value] of Object.entries(parsed)) {
    const match = key.match(re);
    if (!match) continue;
    if (Number(match[1]) !== 0) continue;
    const field = match[2];
    if (!field) continue;
    out[field] = value;
  }
  return out;
}

function mapTradeStatus(value?: string) {
  switch (value) {
    case "1":
      return "paid";
    case "2":
      return "failed";
    case "3":
      return "canceled";
    case "4":
      return "expired";
    case "8":
      return "pending";
    case "9":
      return "unpaid";
    case "0":
      return "initialized";
    default:
      return value ?? "unknown";
  }
}

/**
 * PAYUNi reports wallets as card transactions: PaymentType=1 for all of them,
 * with the wallet in AuthType (1 一次付清, 2 分期, 3 紅利, 4 Apple Pay,
 * 5 Google Pay, 6 Samsung Pay, 7 銀聯, 8 Click to Pay). Wallets get their own
 * method so a query tells them apart from a plain card; the other AuthType
 * values stay "card", the same way ECPay's Credit_* family does.
 */
const PAYUNI_WALLET_AUTH_TYPES: ReadonlyMap<string, string> = new Map([
  ["4", "applepay"],
  ["5", "googlepay"],
  ["6", "samsungpay"],
  ["8", "clicktopay"],
]);

function mapPaymentType(value?: string, authType?: string) {
  switch (value) {
    case "1":
      return PAYUNI_WALLET_AUTH_TYPES.get(authType ?? "") ?? "card";
    case "2":
      return "atm";
    case "3":
      return "cvs";
    case "9":
      return "linepay";
    case "11":
      return "jkopay";
    default:
      return value ?? "unknown";
  }
}

function asString(input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  return String(input);
}

function asNumber(input: unknown): number | undefined {
  // Guard "" too: Number("") is 0, which would misreport a blank TradeAmt (an
  // unpaid/initialized order) as a zero-amount transaction rather than unknown.
  if (input === null || input === undefined || input === "") return undefined;
  const num = Number(input);
  return Number.isNaN(num) ? undefined : num;
}

const PAYUNI_QUERY_ERRORS: Record<string, string> = {
  DEF01002: "資料解密失敗",
  DEF01005: "查無符合商店資料",
  DEF01007: "Hash比對不符合",
  QUERY01001: "未有商店代號",
  QUERY01002: "資料 HASH 比對不符合",
  QUERY01003: "資料解密失敗",
  QUERY01004: "解密資料不存在",
  QUERY01005: "查無符合商店資料",
  QUERY01006: "網路連線異常",
  QUERY02001: "未有商店代號",
  QUERY02002: "商店訂單或訂單編號，請擇一送入",
  QUERY02003: "商店訂單編號，超過長度限制",
  QUERY02004: "商店訂單編號，格式錯誤",
  QUERY02005: "訂單編號，超過長度限制",
  QUERY02006: "訂單編號，格式錯誤",
  QUERY02007: "未有時間戳記",
  QUERY02008: "時間戳記，僅可輸入整數",
  QUERY02009: "時間戳記，已過期",
  QUERY02010: "未有查詢類別",
  QUERY02011: "非可使用的查詢類別",
  QUERY02012: "參數格式錯誤(QueryNo)",
  QUERY02013: "超過單次可查詢筆數上限",
  QUERY03001: "查無符合訂單資料",
  QUERY04001: "未有API處理結果",
  QUERY04002: "回傳加密失敗",
};

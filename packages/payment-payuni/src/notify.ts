import { PaymentError } from "@paid-tw/payment";
import { payuniDecrypt, verifyPayuniHashInfo } from "./crypto.js";

/**
 * PAYUNi NotifyURL / ReturnURL verification (整合式支付頁 UPP).
 *
 * After a UPP payment PAYUNi POSTs the result to NotifyURL from its servers
 * (and carries the same encrypted payload on the browser POST to ReturnURL).
 * Outer form fields (`MerID`, `Version`, `EncryptInfo`, `HashInfo`) wrap an
 * AES-GCM payload with the trade fields. Answer NotifyURL with HTTP 200.
 *
 * Seen on the sandbox: the notify arrives about 1.5 s after the buyer is sent
 * back to ReturnURL; failed card payments are notified too; and a notify
 * answered with a non-200 status was **not re-sent** in the following 18
 * minutes. Do not rely on retries — query the order (`getPayment`) when a
 * notify does not arrive.
 *
 * Verification order matters: HashInfo is compared (constant time) over the
 * ciphertext BEFORE decrypting, so a forged body never reaches the parser.
 * The outer `Status` and `MerID` are not signed and are never trusted on their
 * own.
 */

/** Raw form fields of the notify envelope (all values as strings). */
export type PayuniNotifyBody = Record<string, string>;

/** Loose input: parsed body object, URLSearchParams, or the raw body string. */
export type PayuniNotifyInput =
  | PayuniNotifyBody
  | URLSearchParams
  | string
  | Record<string, string | string[] | undefined | null>;

export interface PayuniNotifyCredentials {
  hashKey: string;
  hashIv: string;
  /** When set, rejects notifies whose signed `MerID` does not match. */
  merchantId?: string;
}

/** Verified, normalized payment-result notification. */
export interface PayuniPaymentNotify {
  /** Decrypted `Status === "SUCCESS"` and `TradeStatus === "1"` (paid). */
  success: boolean;
  /** The decrypted Status verbatim. */
  status: string;
  message: string;
  merchantId: string;
  merTradeNo: string;
  tradeNo?: string;
  amount?: number;
  /** Normalized TradeStatus — same mapping as `getPayment().status` (`paid`, `failed`, …). */
  tradeStatus: string;
  /** Normalized PaymentType + AuthType (`card`, `applepay`, `googlepay`, `atm`, `cvs`, …). */
  method: string;
  /** Raw PaymentType. */
  paymentType?: string;
  /** `PaymentDay`, else `AuthDay` + `AuthTime` as `YYYY-MM-DD HH:mm:ss`. */
  paidAt?: string;
  /** Card/wallet extras, when PaymentType is `"1"`. */
  card?: {
    card6No?: string;
    card4No?: string;
    authCode?: string;
    cardBank?: string;
    authType?: string;
  };
  /** Envelope + full decrypted payload, for anything not normalized above. */
  raw: { envelope: PayuniNotifyBody; decrypted: Record<string, unknown> };
}

/**
 * Verify a NotifyURL / ReturnURL POST: HashInfo over the ciphertext, AES-GCM
 * decrypt, then signed identity checks.
 *
 * @throws {PaymentError} `AUTH` when EncryptInfo/HashInfo is missing, HashInfo
 *   does not match, or the payload does not decrypt under these credentials;
 *   `VALIDATION` when decrypted `MerID`/`MerTradeNo` is missing or `MerID`
 *   disagrees with the outer envelope or `credentials.merchantId`.
 */
export function verifyPayuniPaymentNotify(
  input: PayuniNotifyInput,
  credentials: PayuniNotifyCredentials,
): PayuniPaymentNotify {
  const hashKey = credentials.hashKey?.trim();
  const hashIv = credentials.hashIv?.trim();
  const expectedMerchantId = credentials.merchantId?.trim();
  if (!hashKey || !hashIv) {
    throw new PaymentError("AUTH", "缺少 PAYUNi 憑證（HashKey / HashIV）", "payuni");
  }
  if (Buffer.byteLength(hashKey, "utf8") !== 32 || Buffer.byteLength(hashIv, "utf8") !== 16) {
    throw new PaymentError(
      "AUTH",
      "PAYUNi 憑證長度無效（HashKey 需 32 bytes、HashIV 需 16 bytes）",
      "payuni",
    );
  }

  const envelope = coercePayuniNotifyBody(input);
  const encryptInfo = envelope.EncryptInfo;
  if (!encryptInfo || !envelope.HashInfo) {
    throw new PaymentError("AUTH", "PAYUNi 通知缺少 EncryptInfo 或 HashInfo", "payuni", {
      raw: envelope,
    });
  }
  if (!verifyPayuniHashInfo(encryptInfo, envelope.HashInfo, hashKey, hashIv)) {
    throw new PaymentError("AUTH", "PAYUNi 通知 HashInfo 驗證失敗", "payuni", { raw: envelope });
  }

  let plain: string;
  try {
    plain = payuniDecrypt(encryptInfo, hashKey, hashIv);
  } catch (err) {
    throw new PaymentError("AUTH", "PAYUNi 通知 EncryptInfo 解密失敗", "payuni", {
      raw: envelope,
      cause: err,
    });
  }
  const decrypted = parseNotifyPayload(plain);

  // Only decrypted MerID is authenticated; never fall back to the unsigned outer MerID.
  const merchantId = str(decrypted.MerID) ?? "";
  const merTradeNo = str(decrypted.MerTradeNo) ?? "";
  if (!merchantId || !merTradeNo) {
    throw new PaymentError("VALIDATION", "PAYUNi 通知缺少加密 MerID 或 MerTradeNo", "payuni", {
      raw: { envelope, decrypted },
    });
  }
  if (envelope.MerID && merchantId !== envelope.MerID) {
    throw new PaymentError("VALIDATION", "PAYUNi 通知內外層 MerID 不一致", "payuni", {
      raw: { envelope, decrypted },
    });
  }
  if (expectedMerchantId && merchantId !== expectedMerchantId) {
    throw new PaymentError(
      "VALIDATION",
      `PAYUNi 通知 MerID 不符（expected ${expectedMerchantId}, got ${merchantId}）`,
      "payuni",
      { raw: { envelope, decrypted } },
    );
  }

  const status = str(decrypted.Status);
  const rawTradeStatus = str(decrypted.TradeStatus);
  if (!status || !rawTradeStatus) {
    throw new PaymentError("VALIDATION", "PAYUNi 通知缺少加密 Status 或 TradeStatus", "payuni", {
      raw: { envelope, decrypted },
    });
  }
  const tradeStatus = mapPayuniTradeStatus(rawTradeStatus);
  const paymentType = str(decrypted.PaymentType);
  const authType = str(decrypted.AuthType);
  const method = mapPayuniPaymentType(paymentType, authType);
  return {
    success: status === "SUCCESS" && tradeStatus === "paid",
    status,
    message: str(decrypted.Message) ?? "",
    merchantId,
    merTradeNo,
    tradeNo: str(decrypted.TradeNo),
    amount: num(decrypted.TradeAmt),
    tradeStatus,
    method,
    paymentType,
    paidAt: paidAt(decrypted),
    card:
      paymentType === "1"
        ? {
            card6No: str(decrypted.Card6No),
            card4No: str(decrypted.Card4No),
            authCode: str(decrypted.AuthCode),
            cardBank: str(decrypted.CardBank),
            authType,
          }
        : undefined,
    raw: { envelope, decrypted },
  };
}

/** The decrypted payload is a query string; JSON object is accepted too. */
function parseNotifyPayload(plain: string): Record<string, unknown> {
  const trimmed = plain.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to query-string parsing
    }
  }
  return Object.fromEntries(new URLSearchParams(trimmed).entries());
}

/** Coerce framework-agnostic body shapes into a flat string map. */
export function coercePayuniNotifyBody(input: PayuniNotifyInput): PayuniNotifyBody {
  if (typeof input === "string") {
    return Object.fromEntries(new URLSearchParams(input).entries());
  }
  if (input instanceof URLSearchParams) {
    return Object.fromEntries(input.entries());
  }
  const out: PayuniNotifyBody = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    out[key] = Array.isArray(value) ? String(value[0] ?? "") : String(value);
  }
  return out;
}

/** PAYUNi TradeStatus → normalized status (shared by query + notify paths). */
export function mapPayuniTradeStatus(value?: string): string {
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
 * method so query/notify tell them apart from a plain card; the other AuthType
 * values stay "card", the same way ECPay's Credit_* family does.
 */
const PAYUNI_WALLET_AUTH_TYPES: ReadonlyMap<string, string> = new Map([
  ["4", "applepay"],
  ["5", "googlepay"],
  ["6", "samsungpay"],
  ["8", "clicktopay"],
]);

/** PAYUNi PaymentType (+ optional AuthType) → normalized family (shared by query + notify). */
export function mapPayuniPaymentType(value?: string, authType?: string): string {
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

function paidAt(decrypted: Record<string, unknown>): string | undefined {
  const paymentDay = str(decrypted.PaymentDay);
  if (paymentDay) return paymentDay;
  const day = str(decrypted.AuthDay);
  const time = str(decrypted.AuthTime);
  if (day && time && /^\d{8}$/.test(day) && /^\d{6}$/.test(time)) {
    return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)} ${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}`;
  }
  return undefined;
}

function str(input: unknown): string | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  return typeof input === "string" ? input : JSON.stringify(input);
}

function num(input: unknown): number | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  const value = Number(input);
  return Number.isNaN(value) ? undefined : value;
}

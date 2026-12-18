import { isPaymentError, PaymentError, type PaymentErrorCode } from "@paid-tw/payment";
import { payuniDecrypt, payuniEnvelope, verifyPayuniHashInfo } from "./crypto.js";

/**
 * PAYUNi settlement queries (Version 1.0):
 * - `POST /api/trade/grant_query` — 撥款查詢 (per-transaction payouts to shop balance)
 * - `POST /api/trade/withdraw_query` — 提領查詢 (bank transfers from shop balance)
 *
 * Observed on sandbox and production (December 2026):
 * - Uses Version `"1.0"` (Version `"2.0"` rejects with `API00001`).
 * - Both data and "no data" (`QUERY03002`) / validation errors (`QUERY02002`,
 *   `QUERY02003`, `QUERY02004`) return signed `HashInfo` + encrypted `EncryptInfo`.
 * - Query window is 30 days (`QUERY02004` beyond 30 days).
 */

export const PAYUNI_SETTLEMENT_PATHS = {
  grantQuery: "/api/trade/grant_query",
  withdrawQuery: "/api/trade/withdraw_query",
} as const;

export interface PayuniGrantQueryInput {
  /** Settlement date (`YYYY-MM-DD`, within the last 30 days). */
  queryDate: string;
  /** Optional 1-based page number (500 rows per page). */
  page?: number;
}

export interface PayuniWithdrawQueryInput {
  /** Withdrawal date (`YYYY-MM-DD`, within the last 30 days). */
  queryDate: string;
}

export interface PayuniPageInfo {
  current: number;
  total: number;
}

export interface PayuniGrantRow {
  tradeDate?: string;
  merTradeNo?: string;
  tradeNo?: string;
  merId?: string;
  paymentType?: string;
  bankChannel?: string;
  paymentDate?: string;
  paymentInfo?: string;
  executeAmt?: number;
  fee?: number;
  action?: string;
  fundsAmt?: number;
  type?: string;
  raw: Record<string, unknown>;
}

export interface PayuniGrantQueryResult {
  queryDate: string;
  items: PayuniGrantRow[];
  pageInfo?: PayuniPageInfo;
  raw: Record<string, unknown>;
}

export interface PayuniWithdrawRow {
  withdrawDate?: string;
  processNo?: string;
  merId?: string;
  merName?: string;
  withdrawType?: string;
  withdrawInfo?: string;
  withdrawAmt?: number;
  fee?: number;
  withdrawStatus?: string;
  bankDate?: string;
  bankErrMsg?: string;
  raw: Record<string, unknown>;
}

export interface PayuniWithdrawQueryResult {
  queryDate: string;
  items: PayuniWithdrawRow[];
  raw: Record<string, unknown>;
}

export interface PayuniSettlementContext {
  origin: string;
  merchantId: string;
  hashKey: string;
  hashIv: string;
}

export async function queryPayuniGrants(
  ctx: PayuniSettlementContext,
  input: PayuniGrantQueryInput,
): Promise<PayuniGrantQueryResult> {
  const queryDate = requireValidDate(input.queryDate);
  const page = input.page ?? 1;
  if (!Number.isInteger(page) || page < 1) {
    throw new PaymentError(
      "VALIDATION",
      `PAYUNi grant_query page 需為正整數（收到 ${String(page)}）`,
      "payuni",
    );
  }

  const parsed = await executeSettlementQuery(ctx, {
    path: PAYUNI_SETTLEMENT_PATHS.grantQuery,
    label: "grant_query",
    isGrant: true,
    queryDate,
    page,
  });

  if (str(parsed.Status) === "QUERY03002") {
    return { queryDate, items: [], raw: parsed };
  }

  const rows = extractVerifiedRows(parsed, "grant_query");
  if (!matchesResultMerchant(parsed, rows, ctx.merchantId)) {
    throw new PaymentError("PROVIDER", "PAYUNi grant_query 回應商店代號不符，無法確認", "payuni", {
      raw: parsed,
    });
  }
  if (!matchesSettlementDates(parsed, rows, queryDate, "TradeDate")) {
    throw new PaymentError(
      "PROVIDER",
      "PAYUNi grant_query 回應的日期與查詢日期不符或缺少日期核對資訊，無法確認",
      "payuni",
      { raw: parsed },
    );
  }
  const pageInfo = extractVerifiedPageInfo(parsed, page);

  return {
    queryDate,
    items: rows.map((row) => normalizeGrantRow(row, parsed)),
    pageInfo,
    raw: parsed,
  };
}

export async function queryPayuniWithdrawals(
  ctx: PayuniSettlementContext,
  input: PayuniWithdrawQueryInput,
): Promise<PayuniWithdrawQueryResult> {
  const queryDate = requireValidDate(input.queryDate);

  const parsed = await executeSettlementQuery(ctx, {
    path: PAYUNI_SETTLEMENT_PATHS.withdrawQuery,
    label: "withdraw_query",
    isGrant: false,
    queryDate,
  });

  if (str(parsed.Status) === "QUERY03002") {
    return { queryDate, items: [], raw: parsed };
  }

  const rows = extractVerifiedRows(parsed, "withdraw_query");
  if (!matchesResultMerchant(parsed, rows, ctx.merchantId)) {
    throw new PaymentError(
      "PROVIDER",
      "PAYUNi withdraw_query 回應商店代號不符，無法確認",
      "payuni",
      { raw: parsed },
    );
  }
  if (!matchesSettlementDates(parsed, rows, queryDate, "WithdrawDate")) {
    throw new PaymentError(
      "PROVIDER",
      "PAYUNi withdraw_query 回應的日期與查詢日期不符或缺少日期核對資訊，無法確認",
      "payuni",
      { raw: parsed },
    );
  }

  return {
    queryDate,
    items: rows.map((row) => normalizeWithdrawRow(row, parsed)),
    raw: parsed,
  };
}

type SettlementRequest =
  | { path: string; label: string; isGrant: true; queryDate: string; page: number }
  | { path: string; label: string; isGrant: false; queryDate: string };

async function executeSettlementQuery(
  ctx: PayuniSettlementContext,
  req: SettlementRequest,
): Promise<Record<string, unknown>> {
  const { origin, merchantId, hashKey, hashIv } = ctx;
  const timestamp = nextSettlementTimestamp(merchantId);

  const innerParams = req.isGrant
    ? { MerID: merchantId, QueryDate: req.queryDate, Page: req.page, Timestamp: timestamp }
    : { MerID: merchantId, QueryDate: req.queryDate, Timestamp: timestamp };

  let envelope: { MerID: string; Version: string; EncryptInfo: string; HashInfo: string };
  try {
    envelope = payuniEnvelope(merchantId, "1.0", innerParams, hashKey, hashIv);
  } catch (err) {
    throw new PaymentError("AUTH", "PAYUNi 簽章憑證格式無效（HashKey / HashIV）", "payuni", {
      cause: err,
    });
  }

  let response: Response;
  let text: string;
  try {
    response = await fetch(`${origin}${req.path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "payuni",
      },
      body: new URLSearchParams(envelope),
    });
    if (!response.ok) {
      throw new PaymentError(
        "PROVIDER",
        `PAYUNi ${req.label} failed: ${response.status} ${response.statusText}`,
        "payuni",
        { rawCode: String(response.status) },
      );
    }
    text = await response.text();
  } catch (err) {
    if (isPaymentError(err)) throw err;
    throw new PaymentError("NETWORK", `PAYUNi ${req.label} 連線或讀取回應失敗`, "payuni", {
      cause: err,
    });
  }

  if (process.env.PAID_DEBUG === "1") {
    console.error(`[payuni] ${req.label} status:`, response.status);
    console.error(`[payuni] ${req.label} response:`, text);
  }

  let result: Record<string, unknown>;
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("expected JSON object");
    }
    result = body as Record<string, unknown>;
  } catch (err) {
    throw new PaymentError("PROVIDER", `PAYUNi ${req.label} 回應格式無效（非 JSON）`, "payuni", {
      raw: text,
      cause: err,
    });
  }

  const outerStatus =
    typeof result.Status === "string" && result.Status ? result.Status : undefined;
  const outerMessage =
    typeof result.Message === "string" && result.Message ? result.Message : undefined;

  if (typeof result.EncryptInfo !== "string" || !result.EncryptInfo) {
    if (outerStatus === "QUERY03002") {
      throw new PaymentError(
        "PROVIDER",
        `PAYUNi ${req.label} 回應查無資料（QUERY03002）但沒有可驗證的加密內容，無法確認`,
        "payuni",
        {
          rawCode: outerStatus,
          rawMessage: outerMessage,
          raw: result,
        },
      );
    }
    throw new PaymentError(
      "PROVIDER",
      outerStatus && outerStatus !== "SUCCESS"
        ? `PAYUNi ${req.label} 回應未加密錯誤 ${outerStatus}: ${outerMessage ?? "未知錯誤"}`
        : `PAYUNi ${req.label} 回應缺少可解析資料`,
      "payuni",
      {
        rawCode: outerStatus,
        rawMessage: outerMessage,
        raw: result,
      },
    );
  }

  const rawHashInfo = typeof result.HashInfo === "string" ? result.HashInfo : undefined;
  if (!verifyPayuniHashInfo(result.EncryptInfo, rawHashInfo, hashKey, hashIv)) {
    throw new PaymentError("AUTH", `PAYUNi ${req.label} 回應 HashInfo 驗證失敗`, "payuni", {
      rawCode: outerStatus,
      raw: result,
    });
  }

  let decrypted: string;
  try {
    decrypted = payuniDecrypt(result.EncryptInfo, hashKey, hashIv);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "decrypt_failed";
    throw new PaymentError("PROVIDER", `PAYUNi ${req.label} 回應解密失敗: ${reason}`, "payuni", {
      raw: result,
      cause: err,
    });
  }
  if (process.env.PAID_DEBUG === "1") {
    console.error(`[payuni] ${req.label} decrypted:`, decrypted);
  }

  const parsed = parseSettlementPayload(decrypted);
  if (Object.keys(parsed).length === 0) {
    throw new PaymentError("PROVIDER", `PAYUNi ${req.label} 回應缺少可解析資料`, "payuni", {
      raw: result,
    });
  }

  // Require an authenticated Status inside EncryptInfo; never promote unsigned outer Status.
  const status = str(parsed.Status);
  if (!status) {
    throw new PaymentError(
      "PROVIDER",
      `PAYUNi ${req.label} 回應的加密內容沒有 Status，無法確認查詢結果`,
      "payuni",
      { rawCode: outerStatus, raw: result },
    );
  }

  if (status === "QUERY03002") {
    if (!matchesNoDataRequest(parsed, merchantId, req, timestamp)) {
      throw new PaymentError(
        "PROVIDER",
        `PAYUNi ${req.label} 回應查無資料（QUERY03002）但無法核對請求識別資訊，無法確認`,
        "payuni",
        { rawCode: status, rawMessage: str(parsed.Message), raw: result },
      );
    }
    return parsed;
  }

  if (status !== "SUCCESS") {
    throw settlementError(status, str(parsed.Message), req.label, result);
  }

  if (!matchesSuccessIdentifiers(parsed, req, timestamp)) {
    throw new PaymentError(
      "PROVIDER",
      `PAYUNi ${req.label} 回應的查詢識別資訊與請求不符，無法確認`,
      "payuni",
      { raw: parsed },
    );
  }

  return parsed;
}

function requireValidDate(queryDate: string | undefined): string {
  if (typeof queryDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(queryDate)) {
    throw new PaymentError(
      "VALIDATION",
      `PAYUNi 查詢日期格式需為 YYYY-MM-DD（收到 "${String(queryDate)}"）`,
      "payuni",
    );
  }
  const y = Number(queryDate.slice(0, 4));
  const m = Number(queryDate.slice(5, 7));
  const d = Number(queryDate.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new PaymentError("VALIDATION", `PAYUNi 查詢日期無效（收到 "${queryDate}"）`, "payuni");
  }
  return queryDate;
}

const TIMESTAMP_PRUNE_THRESHOLD = 1024;
const lastTimestamps = new Map<string, number>();
let lastPruneSec = -1;

/**
 * Guarantee strictly increasing per-merchant timestamps across all settlement
 * queries so concurrent or back-to-back grant/withdraw/paged requests within the
 * same second never share a timestamp. Only expired entries (`ts < nowSec`) are
 * pruned at most once per clock second so unexpired records cannot be evicted
 * and bursts never cause quadratic scans.
 */
function nextSettlementTimestamp(merchantId: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  if (lastTimestamps.size >= TIMESTAMP_PRUNE_THRESHOLD && nowSec !== lastPruneSec) {
    lastPruneSec = nowSec;
    for (const [key, ts] of lastTimestamps) {
      if (ts < nowSec) lastTimestamps.delete(key);
    }
  }
  const prev = lastTimestamps.get(merchantId);
  const next = prev !== undefined && prev >= nowSec ? prev + 1 : nowSec;
  lastTimestamps.set(merchantId, next);
  return String(next);
}

function matchesNoDataRequest(
  parsed: Record<string, unknown>,
  merchantId: string,
  req: SettlementRequest,
  timestamp: string,
): boolean {
  if (str(parsed.MerID) !== merchantId) return false;
  if (str(parsed.QueryDate) !== req.queryDate) return false;
  if (str(parsed.Timestamp) !== timestamp) return false;
  return req.isGrant ? str(parsed.Page) === String(req.page) : parsed.Page === undefined;
}

function matchesSuccessIdentifiers(
  parsed: Record<string, unknown>,
  req: SettlementRequest,
  timestamp: string,
): boolean {
  const respDate = str(parsed.QueryDate);
  if (respDate !== undefined && respDate !== req.queryDate) return false;
  const respTs = str(parsed.Timestamp);
  if (respTs !== undefined && respTs !== timestamp) return false;
  if (!req.isGrant) {
    return parsed.Page === undefined && parsed.PageInfo === undefined;
  }
  const respPage = str(parsed.Page);
  if (respPage !== undefined && respPage !== String(req.page)) return false;
  // Require signed page metadata or exact request timestamp so page-1 rows cannot replay into page >= 2.
  return respPage !== undefined || parsed.PageInfo !== undefined || respTs === timestamp;
}

function matchesResultMerchant(
  parsed: Record<string, unknown>,
  rows: Record<string, unknown>[],
  merchantId: string,
): boolean {
  const topMerId = str(parsed.MerID);
  if (topMerId !== undefined && topMerId !== merchantId) return false;
  let sawMerId = topMerId !== undefined;
  for (const row of rows) {
    const rowMerId = str(row.MerID);
    if (rowMerId !== undefined) {
      if (rowMerId !== merchantId) return false;
      sawMerId = true;
    }
  }
  return sawMerId;
}

function extractIsoDate(input: string): string | undefined {
  const m = input.trim().match(/^(\d{4})[-/](\d{2})[-/](\d{2})(?:$|[ T])/);
  if (!m) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function matchesSettlementDates(
  parsed: Record<string, unknown>,
  rows: Record<string, unknown>[],
  queryDate: string,
  rowDateField: "TradeDate" | "WithdrawDate",
): boolean {
  const echoedDate = str(parsed.QueryDate) === queryDate;
  let allRowsMatchedDate = rows.length > 0;
  for (const row of rows) {
    const rawDate = str(row[rowDateField]);
    if (rawDate !== undefined) {
      if (extractIsoDate(rawDate) !== queryDate) return false;
    } else {
      allRowsMatchedDate = false;
    }
  }
  return echoedDate || allRowsMatchedDate;
}

function parseSettlementPayload(input: string): Record<string, unknown> {
  const trimmed = input.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to querystring parse
    }
  }

  const params = new URLSearchParams(trimmed);
  const obj: Record<string, unknown> = {};
  for (const [k, v] of params.entries()) {
    obj[k] = k === "Result" || k === "PageInfo" ? (tryJson(v) ?? v) : v;
  }

  const rows = extractIndexedFlatRows(obj);
  if (rows.length > 0 && obj.Result === undefined) {
    obj.Result = rows;
  }
  const pageInfo = extractFlatPageInfo(obj);
  if (pageInfo && obj.PageInfo === undefined) {
    obj.PageInfo = pageInfo;
  }
  return obj;
}

function extractIndexedFlatRows(obj: Record<string, unknown>): Record<string, unknown>[] {
  const byIndex = new Map<number, Record<string, unknown>>();
  const re = /^Result\[(\d+)\]\[(.+)\]$/;
  for (const [k, v] of Object.entries(obj)) {
    const m = k.match(re);
    if (!m?.[2]) continue;
    const idx = Number(m[1]);
    const field = m[2];
    let row = byIndex.get(idx);
    if (!row) {
      row = {};
      byIndex.set(idx, row);
    }
    row[field] = v;
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
}

function extractFlatPageInfo(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const re = /^PageInfo\[(.+)\]$/;
  for (const [k, v] of Object.entries(obj)) {
    const m = k.match(re);
    if (m?.[1]) out[m[1]] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractVerifiedRows(
  parsed: Record<string, unknown>,
  label: string,
): Record<string, unknown>[] {
  const result = parsed.Result;
  if (result === undefined) {
    throw new PaymentError("PROVIDER", `PAYUNi ${label} 回應缺少 Result 資料`, "payuni", {
      raw: parsed,
    });
  }
  if (Array.isArray(result)) {
    if (result.length === 0) {
      throw new PaymentError("PROVIDER", `PAYUNi ${label} 成功回應的 Result 不可為空`, "payuni", {
        raw: parsed,
      });
    }
    for (const item of result) {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Object.keys(item as Record<string, unknown>).length === 0
      ) {
        throw new PaymentError(
          "PROVIDER",
          `PAYUNi ${label} 回應包含無效的 Result 資料列`,
          "payuni",
          {
            raw: parsed,
          },
        );
      }
    }
    return result as Record<string, unknown>[];
  }
  if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    if (Object.keys(rec).length === 0) {
      throw new PaymentError("PROVIDER", `PAYUNi ${label} 成功回應的 Result 不可為空`, "payuni", {
        raw: parsed,
      });
    }
    return [rec];
  }
  throw new PaymentError("PROVIDER", `PAYUNi ${label} 回應的 Result 格式無效`, "payuni", {
    raw: parsed,
  });
}

function extractVerifiedPageInfo(
  parsed: Record<string, unknown>,
  expectedPage: number,
): PayuniPageInfo | undefined {
  if (parsed.PageInfo === undefined) return undefined;
  const raw = parsed.PageInfo;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PaymentError("PROVIDER", "PAYUNi grant_query 回應的 PageInfo 格式無效", "payuni", {
      raw: parsed,
    });
  }
  const rec = raw as Record<string, unknown>;
  const current = positiveInt(rec.Current);
  const total = positiveInt(rec.Total);
  if (current === undefined || total === undefined || current > total || current !== expectedPage) {
    throw new PaymentError(
      "PROVIDER",
      "PAYUNi grant_query 回應的 PageInfo 頁碼無效或與查詢不符",
      "payuni",
      { raw: parsed },
    );
  }
  return { current, total };
}

const UINT_STRING = /^\d+$/;
const INT_STRING = /^-?\d+$/;

function positiveInt(input: unknown): number | undefined {
  if (typeof input === "number") {
    return Number.isSafeInteger(input) && input >= 1 ? input : undefined;
  }
  if (typeof input !== "string" || !UINT_STRING.test(input)) return undefined;
  const n = Number(input);
  return Number.isSafeInteger(n) && n >= 1 && BigInt(n) === BigInt(input) ? n : undefined;
}

function normalizeGrantRow(
  row: Record<string, unknown>,
  parsed: Record<string, unknown>,
): PayuniGrantRow {
  const hasGrantIdentity =
    str(row.MerTradeNo) !== undefined ||
    str(row.TradeNo) !== undefined ||
    str(row.TradeDate) !== undefined ||
    str(row.ExecuteAmt) !== undefined ||
    str(row.FundsAmt) !== undefined;
  if (!hasGrantIdentity) {
    throw new PaymentError("PROVIDER", "PAYUNi grant_query 回應資料列缺少必要欄位", "payuni", {
      raw: parsed,
    });
  }
  return {
    tradeDate: str(row.TradeDate),
    merTradeNo: str(row.MerTradeNo),
    tradeNo: str(row.TradeNo),
    merId: str(row.MerID),
    paymentType: str(row.PaymentType),
    bankChannel: str(row.BankChannel),
    paymentDate: str(row.PaymentDate),
    paymentInfo: str(row.PaymentInfo),
    executeAmt: optionalSafeInt(row.ExecuteAmt, "ExecuteAmt", "grant_query", parsed),
    fee: optionalSafeInt(row.Fee, "Fee", "grant_query", parsed),
    action: str(row.Action),
    fundsAmt: optionalSafeInt(row.FundsAmt, "FundsAmt", "grant_query", parsed),
    type: str(row.Type),
    raw: row,
  };
}

function normalizeWithdrawRow(
  row: Record<string, unknown>,
  parsed: Record<string, unknown>,
): PayuniWithdrawRow {
  if (str(row.WithdrawDate) === undefined && str(row.Amt) === undefined) {
    throw new PaymentError("PROVIDER", "PAYUNi withdraw_query 回應資料列缺少必要欄位", "payuni", {
      raw: parsed,
    });
  }
  return {
    withdrawDate: str(row.WithdrawDate),
    processNo: str(row.ProcessNo),
    merId: str(row.MerID),
    merName: str(row.MerName),
    withdrawType: str(row.WithdrawType),
    withdrawInfo: str(row.WithdrawInfo),
    withdrawAmt: optionalSafeInt(row.Amt, "Amt", "withdraw_query", parsed),
    fee: optionalSafeInt(row.Fee, "Fee", "withdraw_query", parsed),
    withdrawStatus: str(row.WithdrawStatus),
    bankDate: str(row.BankDate),
    bankErrMsg: str(row.BankErrMsg),
    raw: row,
  };
}

function optionalSafeInt(
  input: unknown,
  field: string,
  label: string,
  parsed: Record<string, unknown>,
): number | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input)) {
      throw new PaymentError("PROVIDER", `PAYUNi ${label} 欄位 ${field} 不是安全整數`, "payuni", {
        raw: parsed,
      });
    }
    return input;
  }
  if (typeof input !== "string") {
    throw new PaymentError("PROVIDER", `PAYUNi ${label} 欄位 ${field} 格式無效`, "payuni", {
      raw: parsed,
    });
  }
  if (!INT_STRING.test(input)) {
    throw new PaymentError("PROVIDER", `PAYUNi ${label} 欄位 ${field} 不是有效整數字串`, "payuni", {
      raw: parsed,
    });
  }
  const value = Number(input);
  if (!Number.isSafeInteger(value) || BigInt(value) !== BigInt(input)) {
    throw new PaymentError("PROVIDER", `PAYUNi ${label} 欄位 ${field} 超出安全整數範圍`, "payuni", {
      raw: parsed,
    });
  }
  return value;
}

function settlementError(status: string, message: string | undefined, label: string, raw: unknown) {
  const rawMessage = (message || undefined) ?? "未知錯誤";
  return new PaymentError(
    mapSettlementStatusToCode(status),
    `PAYUNi ${label} 失敗 ${status}: ${rawMessage}`,
    "payuni",
    {
      rawCode: status,
      rawMessage: message || undefined,
      raw,
    },
  );
}

function mapSettlementStatusToCode(status: string): PaymentErrorCode {
  switch (status) {
    case "QUERY01002":
    case "QUERY01005":
    case "DEF01005":
    case "DEF01007":
      return "AUTH";
    case "QUERY01003":
    case "QUERY01004":
    case "DEF01002":
      return "PROVIDER";
    default:
      return status.startsWith("QUERY01") || status.startsWith("QUERY02")
        ? "VALIDATION"
        : "PROVIDER";
  }
}

function tryJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function str(input: unknown): string | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  if (typeof input === "string") return input;
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  return JSON.stringify(input);
}

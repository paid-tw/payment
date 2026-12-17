import { PaymentError, type PaymentErrorCode } from "@paid-tw/payment";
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
  withdrawAmt?: number;
  withdrawStatus?: string;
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
  if (input.page !== undefined && (!Number.isInteger(input.page) || input.page < 1)) {
    throw new PaymentError(
      "VALIDATION",
      `PAYUNi grant_query page 需為正整數（收到 ${String(input.page)}）`,
      "payuni",
    );
  }

  const parsed = await executeSettlementQuery(ctx, {
    path: PAYUNI_SETTLEMENT_PATHS.grantQuery,
    label: "grant_query",
    queryDate,
    page: input.page,
  });

  if (str(parsed.Status) === "QUERY03002") {
    return { queryDate, items: [], raw: parsed };
  }

  const rows = extractAllRows(parsed);
  if (!matchesResultMerchant(parsed, rows, ctx.merchantId)) {
    throw new PaymentError("PROVIDER", "PAYUNi grant_query 回應商店代號不符，無法確認", "payuni", {
      raw: parsed,
    });
  }

  return {
    queryDate,
    items: rows.map(normalizeGrantRow),
    pageInfo: extractPageInfo(parsed),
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
    queryDate,
  });

  if (str(parsed.Status) === "QUERY03002") {
    return { queryDate, items: [], raw: parsed };
  }

  const rows = extractAllRows(parsed);
  if (!matchesResultMerchant(parsed, rows, ctx.merchantId)) {
    throw new PaymentError(
      "PROVIDER",
      "PAYUNi withdraw_query 回應商店代號不符，無法確認",
      "payuni",
      { raw: parsed },
    );
  }

  return {
    queryDate,
    items: rows.map(normalizeWithdrawRow),
    raw: parsed,
  };
}

async function executeSettlementQuery(
  ctx: PayuniSettlementContext,
  req: { path: string; label: string; queryDate: string; page?: number },
): Promise<Record<string, unknown>> {
  const { origin, merchantId, hashKey, hashIv } = ctx;
  const timestamp = nextSettlementTimestamp(merchantId, req.path, req.queryDate, req.page);
  const envelope = payuniEnvelope(
    merchantId,
    "1.0",
    {
      MerID: merchantId,
      QueryDate: req.queryDate,
      ...(req.page !== undefined ? { Page: req.page } : {}),
      Timestamp: timestamp,
    },
    hashKey,
    hashIv,
  );

  let response: Response;
  try {
    response = await fetch(`${origin}${req.path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "payuni",
      },
      body: new URLSearchParams(envelope),
    });
  } catch (err) {
    throw new PaymentError("NETWORK", `PAYUNi ${req.label} 連線失敗`, "payuni", { cause: err });
  }

  if (!response.ok) {
    throw new PaymentError(
      "PROVIDER",
      `PAYUNi ${req.label} failed: ${response.status} ${response.statusText}`,
      "payuni",
      { rawCode: String(response.status) },
    );
  }

  const text = await response.text();
  if (process.env.PAID_DEBUG === "1") {
    console.error(`[payuni] ${req.label} status:`, response.status);
    console.error(`[payuni] ${req.label} response:`, text);
  }

  let result: { Status?: string; Message?: string; EncryptInfo?: string; HashInfo?: string };
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("expected JSON object");
    }
    result = body as { Status?: string; Message?: string; EncryptInfo?: string; HashInfo?: string };
  } catch (err) {
    throw new PaymentError("PROVIDER", `PAYUNi ${req.label} 回應格式無效（非 JSON）`, "payuni", {
      raw: text,
      cause: err,
    });
  }

  if (typeof result.EncryptInfo !== "string" || !result.EncryptInfo) {
    if (result.Status === "QUERY03002") {
      throw new PaymentError(
        "PROVIDER",
        `PAYUNi ${req.label} 回應查無資料（QUERY03002）但沒有可驗證的加密內容，無法確認`,
        "payuni",
        {
          rawCode: result.Status,
          rawMessage: result.Message || undefined,
          raw: result,
        },
      );
    }
    if (result.Status && result.Status !== "SUCCESS") {
      throw settlementError(result.Status, result.Message, req.label, result);
    }
    throw new PaymentError("PROVIDER", `PAYUNi ${req.label} 回應缺少可解析資料`, "payuni", {
      raw: result,
    });
  }

  if (!verifyPayuniHashInfo(result.EncryptInfo, result.HashInfo, hashKey, hashIv)) {
    throw new PaymentError("AUTH", `PAYUNi ${req.label} 回應 HashInfo 驗證失敗`, "payuni", {
      rawCode: result.Status,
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

  const status = str(parsed.Status) ?? (result.Status === "SUCCESS" ? "SUCCESS" : "");
  if (!status) {
    throw new PaymentError(
      "PROVIDER",
      `PAYUNi ${req.label} 回應的加密內容沒有 Status，無法確認查詢結果`,
      "payuni",
      { rawCode: result.Status, raw: result },
    );
  }

  if (status === "QUERY03002") {
    if (!matchesNoDataRequest(parsed, merchantId, req.queryDate, timestamp, req.page)) {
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

  return parsed;
}

function requireValidDate(queryDate: string | undefined): string {
  if (!queryDate || !/^\d{4}-\d{2}-\d{2}$/.test(queryDate)) {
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

const MAX_TIMESTAMPS = 1024;
const lastTimestamps = new Map<string, number>();

function nextSettlementTimestamp(
  merchantId: string,
  path: string,
  queryDate: string,
  page?: number,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const key = `${merchantId}\0${path}\0${queryDate}\0${page ?? ""}`;
  const prev = lastTimestamps.get(key);
  const next = prev !== undefined && prev >= nowSec ? prev + 1 : nowSec;
  lastTimestamps.delete(key);
  lastTimestamps.set(key, next);
  if (lastTimestamps.size > MAX_TIMESTAMPS) {
    const oldest = lastTimestamps.keys().next().value;
    if (oldest !== undefined) lastTimestamps.delete(oldest);
  }
  return String(next);
}

function matchesNoDataRequest(
  parsed: Record<string, unknown>,
  merchantId: string,
  queryDate: string,
  timestamp: string,
  page?: number,
): boolean {
  if (str(parsed.MerID) !== merchantId) return false;
  if (str(parsed.QueryDate) !== queryDate) return false;
  if (str(parsed.Timestamp) !== timestamp) return false;
  if (page !== undefined && str(parsed.Page) !== String(page)) return false;
  return true;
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

function extractAllRows(parsed: Record<string, unknown>): Record<string, unknown>[] {
  const result = parsed.Result;
  if (Array.isArray(result)) {
    return result.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  }
  if (result && typeof result === "object") {
    return [result as Record<string, unknown>];
  }
  return extractIndexedFlatRows(parsed);
}

function extractPageInfo(parsed: Record<string, unknown>): PayuniPageInfo | undefined {
  const raw = parsed.PageInfo;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const current = num(rec.Current);
  const total = num(rec.Total);
  if (current === undefined || total === undefined) return undefined;
  return { current, total };
}

function normalizeGrantRow(row: Record<string, unknown>): PayuniGrantRow {
  return {
    tradeDate: str(row.TradeDate),
    merTradeNo: str(row.MerTradeNo),
    tradeNo: str(row.TradeNo),
    merId: str(row.MerID),
    paymentType: str(row.PaymentType),
    bankChannel: str(row.BankChannel),
    paymentDate: str(row.PaymentDate),
    paymentInfo: str(row.PaymentInfo),
    executeAmt: num(row.ExecuteAmt),
    fee: num(row.Fee),
    action: str(row.Action),
    fundsAmt: num(row.FundsAmt),
    type: str(row.Type),
    raw: row,
  };
}

function normalizeWithdrawRow(row: Record<string, unknown>): PayuniWithdrawRow {
  return {
    withdrawDate: str(row.WithdrawDate),
    withdrawAmt: num(row.WithdrawAmt),
    withdrawStatus: str(row.WithdrawStatus),
    raw: row,
  };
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

function num(input: unknown): number | undefined {
  if (input === null || input === undefined || input === "") return undefined;
  const value = Number(input);
  return Number.isNaN(value) ? undefined : value;
}

import {
  assertSupports,
  type Capability,
  type CreatePaymentRequest,
  isPaymentError,
  PaymentError,
  type PaymentErrorCode,
  type GetPaymentRequest,
  type NormalizedPaymentData,
  type PaymentProvider,
  type ProviderRuntimeConfig,
  type RefundPaymentRequest,
} from "@paid-tw/payment";
import {
  buildQuery,
  payuniDecrypt,
  payuniEncrypt,
  payuniEnvelope,
  payuniHashInfo,
  verifyPayuniHashInfo,
} from "./crypto.js";
import {
  mapPayuniPaymentType,
  mapPayuniTradeStatus,
  type PayuniNotifyInput,
  type PayuniPaymentNotify,
  verifyPayuniPaymentNotify,
} from "./notify.js";
import {
  PAYUNI_SETTLEMENT_PATHS,
  type PayuniGrantQueryInput,
  type PayuniGrantQueryResult,
  type PayuniWithdrawQueryInput,
  type PayuniWithdrawQueryResult,
  queryPayuniGrants,
  queryPayuniWithdrawals,
} from "./settlement.js";

export const PAYUNI_ORIGINS = {
  sandbox: "https://sandbox-api.payuni.com.tw",
  production: "https://api.payuni.com.tw",
} as const;

export const PAYUNI_PATHS = {
  upp: "/api/upp",
  query: "/api/trade/query",
  /** 交易請退款 (Version 1.0): CloseType=1/-1/2/-2. */
  close: "/api/trade/close",
  /** 交易取消授權 (Version 1.0): voids a trade that is not captured yet. */
  cancel: "/api/trade/cancel",
  ...PAYUNI_SETTLEMENT_PATHS,
} as const;

/** 整合式支付頁 (UPP) Version. */
export const PAYUNI_UPP_VERSION = "2.0";

/** `TradeLExpireSec` bounds for the UPP page, in seconds. */
export const PAYUNI_TRADE_LIMIT = { min: 60, max: 600 } as const;

const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "CREATE_PAYMENT",
  "GET_PAYMENT",
  "REFUND_PAYMENT",
]);

/**
 * PAYUNi's UPP checkout is a **browser form post**: auto-submit `action` +
 * `params` so the buyer reaches the hosted page, then wait for the NotifyURL
 * notify or query the order. Building the form sends nothing to PAYUNi.
 */
export interface PayuniCheckoutForm {
  mode: "redirect";
  action: string;
  method: "POST";
  params: {
    MerID: string;
    Version: string;
    EncryptInfo: string;
    HashInfo: string;
  };
}

/**
 * The UPP optional fields worth typing. Anything else goes through
 * {@link PayuniUppFields.params} verbatim.
 */
export interface PayuniUppFields {
  /** Payer email (`UsrMail`), prefilled on the UPP page. */
  email?: string;
  /** `true` locks the email on the UPP page (`UsrMailFix=1`). */
  emailLocked?: boolean;
  /** Payment window in seconds (`TradeLExpireSec`), 60–600. */
  tradeLimit?: number;
  /** UPP page language (`Lang`), e.g. `zh-tw`. */
  lang?: string;
  /**
   * Escape hatch for any other UPP field, merged verbatim before encryption.
   * Names the adapter derives, signs or types above are rejected rather than
   * silently overridden.
   */
  params?: Record<string, string | number | undefined>;
}

export type PayuniCreatePaymentInput = CreatePaymentRequest & PayuniUppFields;

/**
 * `trade/close` is keyed by PAYUNi's `TradeNo` (UNi 序號) and needs the
 * amount. Either supply `tradeNo` directly, `orderId` (resolved via
 * `getPayment`), or both (verified to belong to the same trade).
 */
export type PayuniRefundInput =
  | (RefundPaymentRequest & { tradeNo?: string; amount: number })
  | { orderId?: string; tradeNo: string; amount: number };

/** Input for `trade/close` actions (請款 / 取消請款 / 取消退款). */
export interface PayuniCreditCloseInput {
  /** PAYUNi TradeNo (UNi 序號). */
  tradeNo: string;
  /** Positive integer amount (TWD). */
  amount: number;
}

export interface PayuniCancelAuthorizationInput {
  /** PAYUNi TradeNo (UNi 序號). */
  tradeNo: string;
}

/** Result of a verified, successful trade action. */
export interface PayuniTradeActionResult {
  tradeNo: string;
  /** Decrypted Status — always `SUCCESS` here (anything else rejects). */
  status: string;
  message: string;
  /** Decrypted payload. */
  raw: Record<string, unknown>;
}

/** PAYUNi narrows the shared contract to its concrete shapes (still assignable). */
export interface PayuniProvider extends PaymentProvider {
  /** Build the signed UPP form (`/api/upp`). Does not contact PAYUNi. */
  createPayment(input: PayuniCreatePaymentInput): Promise<PayuniCheckoutForm>;
  getPayment(input: GetPaymentRequest): Promise<NormalizedPaymentData>;
  /** `trade/close` CloseType=2 (退款) on a captured card trade. */
  refundPayment(
    input: RefundPaymentRequest & { tradeNo?: string; amount: number },
  ): Promise<PayuniTradeActionResult>;
  refundPayment(input: PayuniRefundInput): Promise<PayuniTradeActionResult>;
  /** `trade/close` CloseType=1 (請款) on an authorized card trade. */
  capturePayment(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult>;
  /** `trade/close` CloseType=-1 (取消請款). */
  cancelCapture(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult>;
  /** `trade/close` CloseType=-2 (取消退款). */
  cancelRefund(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult>;
  /** `trade/cancel` (取消授權) on a card trade that is not captured yet. */
  cancelAuthorization(input: PayuniCancelAuthorizationInput): Promise<PayuniTradeActionResult>;
  /** `trade/grant_query` (撥款查詢) for a single day (`YYYY-MM-DD`, within 30 days). */
  queryGrants(input: PayuniGrantQueryInput): Promise<PayuniGrantQueryResult>;
  /** `trade/withdraw_query` (提領查詢) for a single day (`YYYY-MM-DD`, within 30 days). */
  queryWithdrawals(input: PayuniWithdrawQueryInput): Promise<PayuniWithdrawQueryResult>;
  /** Verify a NotifyURL / ReturnURL payment-result POST (HashInfo + AES-GCM). */
  verifyPaymentNotify(input: PayuniNotifyInput): PayuniPaymentNotify;
}

/**
 * PAYUNi (統一金流) adapter. Credentials + host live on the instance; `baseUrl`
 * (or the sandbox flag) selects the gateway origin so tests can point it at an
 * MSW mock. Implements the UPP checkout form, trade-query, notify
 * verification, close actions (`trade/close`), and cancel-authorization (`trade/cancel`).
 */
export function createPayuniProvider(config: ProviderRuntimeConfig): PayuniProvider {
  const origin = (
    config.baseUrl ?? (config.sandbox ? PAYUNI_ORIGINS.sandbox : PAYUNI_ORIGINS.production)
  ).replace(/\/+$/, "");

  const provider: PayuniProvider = {
    name: "payuni",
    capabilities: CAPABILITIES,

    async createPayment(input: PayuniCreatePaymentInput): Promise<PayuniCheckoutForm> {
      assertSupports("payuni", CAPABILITIES, "CREATE_PAYMENT");
      const { merchantId, hashKey, hashIv } = requireCredentials(config);

      if (input.currency && input.currency !== "TWD") {
        throw new PaymentError("VALIDATION", "PAYUNi UPP 僅支援 TWD", "payuni");
      }
      if (input.method !== "card") {
        throw new PaymentError(
          "UNSUPPORTED",
          `PAYUNi createPayment 目前只對應 method="card"（Credit=1），收到 "${input.method}"`,
          "payuni",
        );
      }
      if (typeof input.orderId !== "string" || !MER_TRADE_NO.test(input.orderId)) {
        throw new PaymentError(
          "VALIDATION",
          `PAYUNi MerTradeNo 需為 1-25 碼英數字、底線或連字號（收到 "${String(input.orderId)}"）`,
          "payuni",
        );
      }
      if (!Number.isInteger(input.amount) || input.amount <= 0) {
        throw new PaymentError("VALIDATION", "PAYUNi TradeAmt 需為正整數（TWD）", "payuni");
      }
      if (
        input.tradeLimit !== undefined &&
        (!Number.isInteger(input.tradeLimit) ||
          input.tradeLimit < PAYUNI_TRADE_LIMIT.min ||
          input.tradeLimit > PAYUNI_TRADE_LIMIT.max)
      ) {
        throw new PaymentError(
          "VALIDATION",
          `PAYUNi TradeLExpireSec 需為 ${PAYUNI_TRADE_LIMIT.min}–${PAYUNI_TRADE_LIMIT.max} 秒的整數（收到 ${String(input.tradeLimit)}）`,
          "payuni",
        );
      }

      const fields: Record<string, string | number | undefined> = {
        MerID: merchantId,
        MerTradeNo: input.orderId,
        TradeAmt: input.amount,
        Timestamp: epochSeconds(),
        ProdDesc: input.itemDesc ?? input.orderId,
        UsrMail: input.email,
        UsrMailFix: input.emailLocked ? 1 : undefined,
        NotifyURL: input.notifyUrl,
        ReturnURL: input.returnUrl,
        TradeLExpireSec: input.tradeLimit,
        Lang: input.lang,
        Credit: 1,
      };
      Object.assign(fields, sanitizeExtraParams(input.params));

      let params: PayuniCheckoutForm["params"];
      try {
        params = payuniEnvelope(merchantId, PAYUNI_UPP_VERSION, fields, hashKey, hashIv);
      } catch (err) {
        throw new PaymentError("AUTH", "PAYUNi 簽章憑證格式無效（HashKey / HashIV）", "payuni", {
          cause: err,
        });
      }

      return {
        mode: "redirect",
        action: `${origin}${PAYUNI_PATHS.upp}`,
        method: "POST",
        params,
      };
    },

    async refundPayment(input: PayuniRefundInput): Promise<PayuniTradeActionResult> {
      assertSupports("payuni", CAPABILITIES, "REFUND_PAYMENT");
      const { merchantId } = requireCredentials(config);
      // Snapshot inputs before any await so caller mutations while in flight
      // cannot alter the amount or target sent to trade/close.
      const amount = input.amount;
      const explicitTradeNo = input.tradeNo?.trim();
      const explicitOrderId = input.orderId?.trim();
      if (!Number.isInteger(amount) || amount <= 0) {
        throw new PaymentError("VALIDATION", "PAYUNi 退款需要金額 amount（正整數，TWD）", "payuni");
      }

      if (explicitOrderId) {
        return withTradeLock(`${merchantId}\0order:${explicitOrderId}`, async () => {
          if (explicitTradeNo) {
            return tradeAction(
              PAYUNI_PATHS.close,
              "trade/close",
              explicitTradeNo,
              2,
              amount,
              explicitOrderId,
            );
          }
          const lookup = await provider.getPayment({ merTradeNo: explicitOrderId });
          const resolved = lookup.tradeNo?.trim();
          if (!resolved) {
            throw new PaymentError(
              "PROVIDER",
              "PAYUNi 查詢回應缺少 TradeNo，無法依 orderId 執行退款",
              "payuni",
              { raw: lookup.raw },
            );
          }
          return tradeAction(
            PAYUNI_PATHS.close,
            "trade/close",
            resolved,
            2,
            amount,
            explicitOrderId,
          );
        });
      }
      if (explicitTradeNo) {
        return tradeAction(PAYUNI_PATHS.close, "trade/close", explicitTradeNo, 2, amount);
      }
      throw new PaymentError(
        "VALIDATION",
        "PAYUNi 退款需要 orderId 或 tradeNo（UNi 序號）",
        "payuni",
      );
    },

    async capturePayment(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult> {
      return creditCloseAction(input, 1, "請款");
    },

    async cancelCapture(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult> {
      return creditCloseAction(input, -1, "取消請款");
    },

    async cancelRefund(input: PayuniCreditCloseInput): Promise<PayuniTradeActionResult> {
      return creditCloseAction(input, -2, "取消退款");
    },

    async cancelAuthorization(
      input: PayuniCancelAuthorizationInput,
    ): Promise<PayuniTradeActionResult> {
      requireCredentials(config);
      const tradeNo = requireTradeNo(input.tradeNo, "取消授權");
      return tradeAction(PAYUNI_PATHS.cancel, "trade/cancel", tradeNo);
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
      const plain = buildQuery({
        MerID: merchantId,
        Timestamp: sentTimestamp,
        MerTradeNo: sentMerTradeNo,
        TradeNo: sentTradeNo,
      });

      let encryptInfo: string;
      let hashInfo: string;
      try {
        encryptInfo = payuniEncrypt(plain, hashKey, hashIv);
        hashInfo = payuniHashInfo(encryptInfo, hashKey, hashIv);
      } catch (err) {
        throw new PaymentError("AUTH", "PAYUNi 簽章憑證格式無效（HashKey / HashIV）", "payuni", {
          cause: err,
        });
      }

      let response: Response;
      let text: string;
      try {
        response = await fetch(`${origin}${PAYUNI_PATHS.query}`, {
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
        if (!response.ok) {
          throw new PaymentError(
            "PROVIDER",
            `PAYUNi query failed: ${response.status} ${response.statusText}`,
            "payuni",
            { rawCode: String(response.status) },
          );
        }
        text = await response.text();
      } catch (err) {
        if (isPaymentError(err)) throw err;
        throw new PaymentError("NETWORK", "PAYUNi query 連線或讀取回應失敗", "payuni", {
          cause: err,
        });
      }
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

      if (!verifyPayuniHashInfo(result.EncryptInfo, result.HashInfo, hashKey, hashIv)) {
        throw new PaymentError("AUTH", "PAYUNi 回應 HashInfo 驗證失敗", "payuni", {
          rawCode: result.Status,
          raw: result,
        });
      }

      let decrypted: string;
      try {
        decrypted = payuniDecrypt(result.EncryptInfo, hashKey, hashIv);
      } catch (err) {
        const reason = err instanceof Error ? err.message : "decrypt_failed";
        throw new PaymentError("PROVIDER", `PAYUNi 回應解密失敗: ${reason}`, "payuni", {
          raw: result,
          cause: err,
        });
      }
      if (process.env.PAID_DEBUG === "1") {
        console.error("[payuni] decrypted:", decrypted);
      }

      const parsed = parseDecryptedPayload(decrypted);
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

    verifyPaymentNotify(input: PayuniNotifyInput): PayuniPaymentNotify {
      const { merchantId, hashKey, hashIv } = requireCredentials(config);
      return verifyPayuniPaymentNotify(input, { merchantId, hashKey, hashIv });
    },

    async queryGrants(input: PayuniGrantQueryInput): Promise<PayuniGrantQueryResult> {
      const { merchantId, hashKey, hashIv } = requireCredentials(config);
      return queryPayuniGrants({ origin, merchantId, hashKey, hashIv }, input);
    },

    async queryWithdrawals(input: PayuniWithdrawQueryInput): Promise<PayuniWithdrawQueryResult> {
      const { merchantId, hashKey, hashIv } = requireCredentials(config);
      return queryPayuniWithdrawals({ origin, merchantId, hashKey, hashIv }, input);
    },
  };

  return provider;

  async function creditCloseAction(
    input: PayuniCreditCloseInput,
    closeType: 1 | -1 | 2 | -2,
    label: string,
  ): Promise<PayuniTradeActionResult> {
    requireCredentials(config);
    const tradeNo = requireTradeNo(input.tradeNo, label);
    const amount = input.amount;
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new PaymentError(
        "VALIDATION",
        `PAYUNi ${label}需要金額 amount（正整數，TWD）`,
        "payuni",
      );
    }
    return tradeAction(PAYUNI_PATHS.close, "trade/close", tradeNo, closeType, amount);
  }

  /**
   * POST a Version 1.0 trade action (`trade/close` or `trade/cancel`), serialized
   * per merchant/trade across provider instances, and accept only a verified,
   * request-reconciled payload whose decrypted Status is SUCCESS. Once the request
   * may have reached PAYUNi, any ambiguous transport, HTTP, body-read,
   * verification, error-binding, or reconciliation failure rejects with `UNKNOWN`.
   */
  async function tradeAction(
    path: string,
    label: string,
    tradeNo: string,
    closeType?: 1 | -1 | 2 | -2,
    amount?: number,
    expectedOrderId?: string,
  ): Promise<PayuniTradeActionResult> {
    const { merchantId, hashKey, hashIv } = requireCredentials(config);
    return withTradeLock(`${merchantId}\0trade:${tradeNo}`, async () => {
      const sentTimestamp = nextTradeActionTimestamp(merchantId, tradeNo, closeType, amount);

      let envelope: { MerID: string; Version: string; EncryptInfo: string; HashInfo: string };
      try {
        envelope = payuniEnvelope(
          merchantId,
          "1.0",
          {
            MerID: merchantId,
            TradeNo: tradeNo,
            Timestamp: sentTimestamp,
            ...(closeType !== undefined ? { CloseType: closeType, TradeAmt: amount } : {}),
          },
          hashKey,
          hashIv,
        );
      } catch (err) {
        throw new PaymentError("AUTH", "PAYUNi 簽章憑證格式無效（HashKey / HashIV）", "payuni", {
          cause: err,
        });
      }

      // Fetch pre-action state inside the trade lock; if the trade is not found,
      // orderId disagrees, or the reconciliation baseline is missing, reject
      // before sending any mutating action.
      const beforeSnapshot = await provider.getPayment({ tradeNo });
      if (expectedOrderId && beforeSnapshot.merTradeNo !== expectedOrderId) {
        throw new PaymentError(
          "VALIDATION",
          "PAYUNi 退款的 orderId 與 tradeNo 對應訂單不符",
          "payuni",
          { raw: beforeSnapshot.raw },
        );
      }
      const beforeBaseline = requireReconciliationBaseline(beforeSnapshot, closeType, label);

      let response: Response;
      let text: string;
      try {
        response = await fetch(`${origin}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "payuni",
          },
          body: new URLSearchParams(envelope),
        });
        if (!response.ok) {
          throw new PaymentError(
            "UNKNOWN",
            `PAYUNi ${label} HTTP ${response.status} ${response.statusText}，無法確認結果`,
            "payuni",
            { rawCode: String(response.status) },
          );
        }
        text = await response.text();
      } catch (err) {
        if (isPaymentError(err)) throw err;
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 連線或讀取回應失敗，無法確認結果`,
          "payuni",
          { cause: err },
        );
      }

      if (process.env.PAID_DEBUG === "1") {
        console.error(`[payuni] ${label} status:`, response.status);
        console.error(`[payuni] ${label} response:`, text);
      }
      let result: PayuniQueryResponse;
      try {
        const body: unknown = JSON.parse(text);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new Error("expected JSON object");
        }
        result = body as PayuniQueryResponse;
      } catch (err) {
        throw new PaymentError("UNKNOWN", `PAYUNi ${label} 回應不是 JSON，無法確認結果`, "payuni", {
          raw: text,
          cause: err,
        });
      }

      if (typeof result.EncryptInfo !== "string" || !result.EncryptInfo) {
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 回應沒有可驗證的加密內容，無法確認結果`,
          "payuni",
          {
            rawCode: asString(result.Status),
            rawMessage: asString(result.Message),
            raw: result,
          },
        );
      }
      if (!verifyPayuniHashInfo(result.EncryptInfo, result.HashInfo, hashKey, hashIv)) {
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 回應 HashInfo 驗證失敗，無法確認結果`,
          "payuni",
          { rawCode: asString(result.Status), raw: result },
        );
      }

      let decryptedRaw: string;
      try {
        decryptedRaw = payuniDecrypt(result.EncryptInfo, hashKey, hashIv);
      } catch (err) {
        throw new PaymentError("UNKNOWN", `PAYUNi ${label} 回應解密失敗，無法確認結果`, "payuni", {
          raw: result,
          cause: err,
        });
      }
      if (process.env.PAID_DEBUG === "1") {
        console.error(`[payuni] ${label} decrypted:`, decryptedRaw);
      }
      const decrypted = parseDecryptedPayload(decryptedRaw);

      const status = asString(decrypted.Status);
      const message = asString(decrypted.Message) ?? "";
      const exactIdentity = matchesExactTradeActionIdentity(
        decrypted,
        merchantId,
        tradeNo,
        closeType,
      );
      const conflictingIdentity = hasConflictingSignedIdentity(
        decrypted,
        merchantId,
        tradeNo,
        closeType,
        amount,
        sentTimestamp,
      );

      if (status === "SUCCESS") {
        if (!exactIdentity || conflictingIdentity) {
          throw new PaymentError(
            "UNKNOWN",
            `PAYUNi ${label} 回應的交易識別資訊與請求不符，無法確認結果`,
            "payuni",
            { rawCode: status, raw: result },
          );
        }

        let afterSnapshot: NormalizedPaymentData;
        try {
          afterSnapshot = await provider.getPayment({ tradeNo });
        } catch (err) {
          throw new PaymentError(
            "UNKNOWN",
            `PAYUNi ${label} 後續對帳查詢失敗，無法確認是否已套用於本次請求`,
            "payuni",
            { rawCode: status, raw: result, cause: err },
          );
        }
        if (!reconcilesTradeAction(beforeBaseline, afterSnapshot, closeType, amount)) {
          throw new PaymentError(
            "UNKNOWN",
            `PAYUNi ${label} 回應無法確認已套用於本次請求，請先查詢訂單狀態`,
            "payuni",
            { rawCode: status, raw: result },
          );
        }

        return { tradeNo, status, message, raw: decrypted };
      }

      if (!status) {
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 回應的加密內容沒有 Status，無法確認結果`,
          "payuni",
          { rawCode: asString(result.Status), raw: result },
        );
      }

      if (conflictingIdentity) {
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 回應的錯誤識別資訊與請求衝突，無法確認結果`,
          "payuni",
          { rawCode: status, rawMessage: message || undefined, raw: result },
        );
      }

      const boundError =
        exactIdentity &&
        asString(decrypted.Timestamp) === sentTimestamp &&
        (closeType === undefined || asString(decrypted.TradeAmt) === String(amount));
      if (!boundError) {
        throw new PaymentError(
          "UNKNOWN",
          `PAYUNi ${label} 回應的錯誤無法確認歸屬於本次請求，請先查詢訂單狀態`,
          "payuni",
          { rawCode: status, rawMessage: message || undefined, raw: result },
        );
      }
      throw tradeActionError(status, message, label, result);
    });
  }
}

const activeTradeLocks = new Map<string, Promise<void>>();

async function withTradeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = activeTradeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = prev.then(
    () => gate,
    () => gate,
  );
  activeTradeLocks.set(key, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (activeTradeLocks.get(key) === chain) {
      activeTradeLocks.delete(key);
    }
  }
}

function requireTradeNo(tradeNo: string | undefined, label: string): string {
  const trimmed = tradeNo?.trim();
  if (!trimmed) {
    throw new PaymentError("VALIDATION", `PAYUNi ${label}需要 tradeNo（UNi 序號）`, "payuni");
  }
  return trimmed;
}

const MAX_TRACKED_ACTION_TIMESTAMPS = 1024;
const lastActionTimestampSec = new Map<string, number>();

function nextTradeActionTimestamp(
  merchantId: string,
  tradeNo: string,
  closeType?: 1 | -1 | 2 | -2,
  amount?: number,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const key = `${merchantId}\0${tradeNo}\0${closeType ?? "cancel"}\0${amount ?? ""}`;
  const prev = lastActionTimestampSec.get(key);
  const next = prev !== undefined && prev >= nowSec ? prev + 1 : nowSec;
  lastActionTimestampSec.delete(key);
  lastActionTimestampSec.set(key, next);
  if (lastActionTimestampSec.size > MAX_TRACKED_ACTION_TIMESTAMPS) {
    const oldest = lastActionTimestampSec.keys().next().value;
    if (oldest !== undefined) lastActionTimestampSec.delete(oldest);
  }
  return String(next);
}

function matchesExactTradeActionIdentity(
  decrypted: Record<string, unknown>,
  merchantId: string,
  tradeNo: string,
  closeType?: 1 | -1 | 2 | -2,
): boolean {
  if (asString(decrypted.MerID) !== merchantId) return false;
  if (asString(decrypted.TradeNo) !== tradeNo) return false;
  if (closeType !== undefined) {
    return asString(decrypted.CloseType) === String(closeType);
  }
  return decrypted.CloseType === undefined;
}

function hasConflictingSignedIdentity(
  decrypted: Record<string, unknown>,
  merchantId: string,
  tradeNo: string,
  closeType?: 1 | -1 | 2 | -2,
  amount?: number,
  sentTimestamp?: string,
): boolean {
  const respMerId = asString(decrypted.MerID);
  if (respMerId !== undefined && respMerId !== merchantId) return true;
  const respTradeNo = asString(decrypted.TradeNo);
  if (respTradeNo !== undefined && respTradeNo !== tradeNo) return true;
  const respCloseType = asString(decrypted.CloseType);
  if (closeType !== undefined) {
    if (respCloseType !== undefined && respCloseType !== String(closeType)) return true;
  } else if (respCloseType !== undefined) {
    return true;
  }
  const respAmt = asString(decrypted.TradeAmt);
  if (amount !== undefined && respAmt !== undefined && respAmt !== String(amount)) return true;
  const respTimestamp = asString(decrypted.Timestamp);
  if (
    sentTimestamp !== undefined &&
    respTimestamp !== undefined &&
    respTimestamp !== sentTimestamp
  ) {
    return true;
  }
  return false;
}

const CANCELABLE_PRE_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "pending",
  "unpaid",
  "initialized",
]);

const NON_CANCELABLE_PRE_STATUSES: ReadonlySet<string> = new Set(["failed", "canceled", "expired"]);

function requireReconciliationBaseline(
  before: NormalizedPaymentData,
  closeType: 1 | -1 | 2 | -2 | undefined,
  label: string,
): number | undefined {
  if (closeType === undefined) {
    if (!CANCELABLE_PRE_STATUSES.has(before.status)) {
      throw new PaymentError(
        NON_CANCELABLE_PRE_STATUSES.has(before.status) ? "CONFLICT" : "PROVIDER",
        `PAYUNi ${label} 前置訂單狀態為 "${before.status}"，無法取消授權`,
        "payuni",
        { raw: before.raw },
      );
    }
    return undefined;
  }

  const bRaw = asRecord(before.raw);
  if (closeType === 2 || closeType === -2) {
    const remain = asNumber(bRaw?.RemainAmt);
    if (remain === undefined) {
      throw new PaymentError(
        "PROVIDER",
        `PAYUNi ${label} 前置查詢缺少 RemainAmt，無法對帳，未送出變更請求`,
        "payuni",
        { raw: before.raw },
      );
    }
    return remain;
  }

  const closeAmt = asNumber(bRaw?.CloseAmt);
  if (closeAmt === undefined) {
    throw new PaymentError(
      "PROVIDER",
      `PAYUNi ${label} 前置查詢缺少 CloseAmt，無法對帳，未送出變更請求`,
      "payuni",
      { raw: before.raw },
    );
  }
  return closeAmt;
}

function reconcilesTradeAction(
  beforeBaseline: number | undefined,
  after: NormalizedPaymentData,
  closeType?: 1 | -1 | 2 | -2,
  amount?: number,
): boolean {
  if (closeType === undefined) {
    return after.status === "canceled";
  }
  if (beforeBaseline === undefined || !amount) return false;

  const aRaw = asRecord(after.raw);
  switch (closeType) {
    case 2: {
      // PAYUNi's RefundAmt only records the latest refund, not cumulative totals;
      // reconcile strictly from the RemainAmt pair.
      const aRemain = asNumber(aRaw?.RemainAmt);
      return aRemain !== undefined && beforeBaseline - aRemain === amount;
    }
    case 1: {
      const aCloseAmt = asNumber(aRaw?.CloseAmt);
      return aCloseAmt !== undefined && aCloseAmt - beforeBaseline === amount;
    }
    case -1: {
      const aCloseAmt = asNumber(aRaw?.CloseAmt);
      return aCloseAmt !== undefined && beforeBaseline - aCloseAmt === amount;
    }
    case -2: {
      // Cancel-refund increases RemainAmt; RefundAmt stays at the canceled record amount.
      const aRemain = asNumber(aRaw?.RemainAmt);
      return aRemain !== undefined && aRemain - beforeBaseline === amount;
    }
  }
}

function asRecord(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

function tradeActionError(
  status: string,
  message: string | undefined,
  label: string,
  raw: unknown,
): PaymentError {
  const rawMessage = (message || undefined) ?? "未知錯誤";
  const code = mapTradeActionStatusToCode(status);
  return new PaymentError(code, `PAYUNi ${label} 失敗 ${status}: ${rawMessage}`, "payuni", {
    rawCode: status,
    rawMessage: message || undefined,
    raw,
  });
}

function mapTradeActionStatusToCode(status: string): PaymentErrorCode {
  switch (status) {
    case "DEF01005":
    case "DEF01007":
    case "CLOSE01002":
    case "CLOSE01005":
    case "CANCEL01002":
    case "CANCEL01005":
      return "AUTH";
    case "CLOSE03001":
    case "CANCEL03001":
      return "NOT_FOUND";
    default:
      if (
        status.startsWith("CLOSE01") ||
        status.startsWith("CLOSE02") ||
        status.startsWith("CANCEL01") ||
        status.startsWith("CANCEL02")
      ) {
        return "VALIDATION";
      }
      return "PROVIDER";
  }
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
  const parsedTimestamp = asString(parsed.Timestamp);
  if (parsedTimestamp !== undefined && parsedTimestamp !== queryContext.timestamp) return false;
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
  if (Buffer.byteLength(hashKey, "utf8") !== 32 || Buffer.byteLength(hashIv, "utf8") !== 16) {
    throw new PaymentError(
      "AUTH",
      "PAYUNi 憑證長度無效（HashKey 需 32 bytes、HashIV 需 16 bytes）",
      "payuni",
    );
  }
  return { merchantId, hashKey, hashIv };
}

/** PAYUNi MerTradeNo: up to 25 characters of [A-Za-z0-9_-]. */
const MER_TRADE_NO = /^[A-Za-z0-9_-]{1,25}$/;

function epochSeconds(): string {
  return String(Math.floor(Date.now() / 1000));
}

/** UPP fields this adapter derives or signs, mapped (lowercase) to how a caller sets them. */
const RESERVED_UPP_PARAMS: ReadonlyMap<string, string | null> = new Map([
  ["merid", "provider config (merchantId)"],
  ["version", null],
  ["timestamp", null],
  ["mertradeno", "orderId"],
  ["tradeamt", "amount"],
  ["proddesc", "itemDesc"],
  ["notifyurl", "notifyUrl"],
  ["returnurl", "returnUrl"],
  ["credit", 'method: "card"'],
  ["usrmail", "email"],
  ["usrmailfix", "emailLocked"],
  ["tradelexpiresec", "tradeLimit"],
  ["lang", "lang"],
]);

/**
 * Response-only notify/query fields that must never be signed into an outbound
 * checkout form (otherwise a signed UPP form could be replayed to verifyPaymentNotify).
 */
const RESPONSE_ONLY_UPP_PARAMS: ReadonlySet<string> = new Set([
  "status",
  "message",
  "tradestatus",
  "tradeno",
  "paymenttype",
  "paymentday",
  "authtype",
  "authday",
  "authtime",
  "authcode",
  "authbank",
  "authbankname",
  "card6no",
  "card4no",
  "cardbank",
  "cardinst",
  "firstamt",
  "eachamt",
  "gateway",
  "rescode",
  "rescodemsg",
  "closestatus",
  "closeamt",
  "refundstatus",
  "refundamt",
  "remainamt",
  "tradefee",
  "result",
  "pageinfo",
]);

const UPP_PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Stringify passthrough values, drop `undefined`, refuse names we own or response-only fields. */
function sanitizeExtraParams(
  extra: Record<string, string | number | undefined> | undefined,
): Record<string, string | number> {
  const out: Record<string, string | number> = Object.create(null) as Record<
    string,
    string | number
  >;
  if (!extra) return out;
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (!UPP_PARAM_NAME.test(name) || lower === "constructor" || lower === "prototype") {
      throw new PaymentError(
        "VALIDATION",
        `PAYUNi params 的欄位名稱需為英數字與底線且以字母開頭（收到 "${name}"）`,
        "payuni",
      );
    }
    if (RESERVED_UPP_PARAMS.has(lower)) {
      const alternative = RESERVED_UPP_PARAMS.get(lower) ?? null;
      throw new PaymentError(
        "VALIDATION",
        `PAYUNi params.${name} 由 adapter 產生或已有具名參數，不可覆寫` +
          (alternative ? `（請改用 ${alternative}）` : ""),
        "payuni",
      );
    }
    if (RESPONSE_ONLY_UPP_PARAMS.has(lower)) {
      throw new PaymentError(
        "VALIDATION",
        `PAYUNi params.${name} 為回應專用欄位，不可納入簽章結帳表單`,
        "payuni",
      );
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new PaymentError(
        "VALIDATION",
        `PAYUNi params.${name} 不是有效數值（收到 ${String(value)}）`,
        "payuni",
      );
    }
    out[name] = value;
  }
  return out;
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
    status: mapPayuniTradeStatus(asString(result?.TradeStatus)),
    method: mapPayuniPaymentType(asString(result?.PaymentType), asString(result?.AuthType)),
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

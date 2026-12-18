/**
 * PAYUNi trade-query payloads, in the three decrypted shapes the adapter's
 * parser handles. Field names/values mirror PAYUNi's documented `trade/query`
 * response; the surrounding envelope is AES-encrypted locally with the test key
 * (see server.ts) so the full decrypt -> parse -> normalize path runs offline
 * and deterministically. Re-capture field-exact payloads from the sandbox with
 * PAYUNI_LIVE=1 (see live.test.ts).
 */

/** Shape 1 — decrypted body is a JSON object with a `Result` array. */
export const QUERY_JSON_PAID = JSON.stringify({
  Status: "SUCCESS",
  Message: "Success",
  MerID: "TESTMER01",
  Result: [
    {
      TradeNo: "UNI20260630000001",
      MerTradeNo: "ORDER-123",
      TradeStatus: "1",
      TradeAmt: "100",
      PaymentType: "1",
      PaymentDay: "2026-06-30 12:00:00",
      Card6No: "400022",
      Card4No: "1234",
      CardBank: "807",
      AuthCode: "123456",
      TradeFee: "3",
    },
  ],
});

/** Shape 2 — decrypted body is a querystring with flattened Result[0][Field] keys. */
export const QUERY_FLAT_LINEPAY = [
  "Status=SUCCESS",
  "Message=Success",
  "MerID=TESTMER01",
  "Result[0][TradeNo]=UNI20260630000002",
  "Result[0][MerTradeNo]=ORDER-456",
  "Result[0][TradeStatus]=1",
  "Result[0][TradeAmt]=250",
  "Result[0][PaymentType]=9",
  "Result[0][PaymentDay]=2026-06-30 13:30:00",
].join("&");

/** Shape 3 — decrypted body is a querystring whose `Result` is a JSON string. */
export const QUERY_QS_JSON_RESULT = [
  "Status=SUCCESS",
  "MerID=TESTMER01",
  `Result=${encodeURIComponent(
    JSON.stringify([
      {
        TradeNo: "UNI20260630000003",
        MerTradeNo: "ORDER-789",
        TradeStatus: "8",
        TradeAmt: "80",
        PaymentType: "2",
      },
    ]),
  )}`,
].join("&");

/**
 * Verbatim `QUERY03001` decrypted querystrings recorded from PAYUNi sandbox
 * (`POST /api/trade/query`, 2026-12-15; `MerID` redacted to `TESTMER01`).
 */
export const QUERY_NOT_FOUND_MER_TRADE_NO =
  "Status=QUERY03001&Message=%E6%9F%A5%E7%84%A1%E7%AC%A6%E5%90%88%E8%A8%82%E5%96%AE%E8%B3%87%E6%96%99&MerID=TESTMER01&MerTradeNo=paidnope1797359630&Timestamp=1797359630";

export const QUERY_NOT_FOUND_TRADE_NO =
  "Status=QUERY03001&Message=%E6%9F%A5%E7%84%A1%E7%AC%A6%E5%90%88%E8%A8%82%E5%96%AE%E8%B3%87%E6%96%99&MerID=TESTMER01&TradeNo=1700000000000000001&Timestamp=1797359630";

/**
 * Derive a `QUERY03001` payload from the recorded sandbox template above,
 * substituting only the request-dependent values (`MerID`, `MerTradeNo`/`TradeNo`,
 * `Timestamp`).
 */
export function queryNotFoundPayload(fields: {
  merId: string;
  merTradeNo?: string;
  tradeNo?: string;
  timestamp: string;
}): string {
  const template =
    fields.tradeNo !== undefined ? QUERY_NOT_FOUND_TRADE_NO : QUERY_NOT_FOUND_MER_TRADE_NO;
  const params = new URLSearchParams(template);
  params.set("MerID", fields.merId);
  if (fields.merTradeNo !== undefined) params.set("MerTradeNo", fields.merTradeNo);
  if (fields.tradeNo !== undefined) params.set("TradeNo", fields.tradeNo);
  params.set("Timestamp", fields.timestamp);
  return params.toString();
}

/**
 * A wallet payment as `trade/query` reports it: PaymentType stays "1" (card) and
 * AuthType names the wallet ("4" = Apple Pay). Field names follow a sandbox
 * Click to Pay / Apple Pay query; values are placeholders.
 */
export function queryWalletPaid(authType: string | undefined): string {
  return JSON.stringify({
    Status: "SUCCESS",
    Message: "Success",
    MerID: "TESTMER01",
    Result: [
      {
        MerTradeNo: "ORDER-321",
        TradeNo: "UNI20260630000004",
        TradeAmt: "100",
        TradeFee: "3",
        TradeStatus: "1",
        PaymentType: "1",
        PaymentDay: "2026-06-30 14:00:00",
        CreateDay: "2026-06-30 14:00:00",
        Gateway: "2",
        DataSource: "A",
        Card4No: "0000",
        CardInst: "1",
        AuthCode: "000000",
        ...(authType === undefined ? {} : { AuthType: authType }),
        CardBank: "000",
        CloseStatus: "2",
        CloseAmt: "100",
        RemainAmt: "100",
      },
    ],
  });
}

/**
 * NotifyURL / ReturnURL payload (decrypted query string) for a paid UPP card
 * payment. Field set mirrors sandbox card notifies reported in issue #15
 * (`AuthDay`/`AuthTime`, `Card4No`, `CardBank`, `AuthType`, without `Card6No`
 * or `PaymentDay`); values are placeholders.
 */
export const NOTIFY_CARD_PAID = [
  "Status=SUCCESS",
  `Message=${encodeURIComponent("授權成功")}`,
  "MerID=TESTMER01",
  "MerTradeNo=ORDER-123",
  "TradeNo=UNI20260630000001",
  "TradeAmt=100",
  "TradeStatus=1",
  "PaymentType=1",
  "AuthType=1",
  "AuthDay=20260630",
  "AuthTime=120000",
  "AuthCode=123456",
  "AuthBank=807",
  `AuthBankName=${encodeURIComponent("永豐銀行")}`,
  "CardBank=807",
  "Card4No=1234",
  "CardInst=1",
  "FirstAmt=100",
  "EachAmt=0",
  "Gateway=2",
  "ResCode=00",
  `ResCodeMsg=${encodeURIComponent("授權成功")}`,
].join("&");

/**
 * Wallet UPP notify (Apple Pay = AuthType 4 with PaymentType 1).
 */
export const NOTIFY_WALLET_APPLEPAY_PAID = NOTIFY_CARD_PAID.replace("AuthType=1", "AuthType=4");

/**
 * A declined test card notify. Sandbox reports a `CREDIT*` error Status and
 * `TradeStatus=2` (failed).
 */
export const NOTIFY_CARD_FAILED = [
  "Status=CREDIT02001",
  `Message=${encodeURIComponent("授權失敗")}`,
  "MerID=TESTMER01",
  "MerTradeNo=ORDER-124",
  "TradeNo=UNI20260630000004",
  "TradeAmt=120",
  "TradeStatus=2",
  "PaymentType=1",
].join("&");

/**
 * Verbatim `QUERY03002` decrypted querystrings recorded from PAYUNi sandbox
 * (`POST /api/trade/grant_query` and `POST /api/trade/withdraw_query`, 2026-12-17;
 * `MerID` redacted to `TESTMER01`).
 */
export const GRANT_QUERY_NO_DATA =
  "Status=QUERY03002&Message=%E6%9F%A5%E7%84%A1%E7%AC%A6%E5%90%88%E6%92%A5%E6%AC%BE%E8%B3%87%E6%96%99&MerID=TESTMER01&Timestamp=1797525883&QueryDate=2026-12-17";

export const GRANT_QUERY_NO_DATA_PAGED =
  "Status=QUERY03002&Message=%E6%9F%A5%E7%84%A1%E7%AC%A6%E5%90%88%E6%92%A5%E6%AC%BE%E8%B3%87%E6%96%99&MerID=TESTMER01&Timestamp=1797525891&QueryDate=2026-12-17&Page=1";

export const WITHDRAW_QUERY_NO_DATA =
  "Status=QUERY03002&Message=%E6%9F%A5%E7%84%A1%E7%AC%A6%E5%90%88%E6%8F%90%E9%A0%98%E8%B3%87%E6%96%99&MerID=TESTMER01&Timestamp=1797525895&QueryDate=2026-12-17";

export function grantNoDataPayload(fields: {
  merId: string;
  queryDate: string;
  timestamp: string;
  page?: string;
}): string {
  const template = fields.page !== undefined ? GRANT_QUERY_NO_DATA_PAGED : GRANT_QUERY_NO_DATA;
  const params = new URLSearchParams(template);
  params.set("MerID", fields.merId);
  params.set("QueryDate", fields.queryDate);
  params.set("Timestamp", fields.timestamp);
  if (fields.page !== undefined) params.set("Page", fields.page);
  return params.toString();
}

export function withdrawNoDataPayload(fields: {
  merId: string;
  queryDate: string;
  timestamp: string;
}): string {
  const params = new URLSearchParams(WITHDRAW_QUERY_NO_DATA);
  params.set("MerID", fields.merId);
  params.set("QueryDate", fields.queryDate);
  params.set("Timestamp", fields.timestamp);
  return params.toString();
}

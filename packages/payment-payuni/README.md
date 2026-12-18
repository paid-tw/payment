# `@paid-tw/payment-payuni`

PAYUNi 統一金流 adapter for [`@paid-tw/payment`](../payment).

Implements **createPayment** (整合式支付頁 UPP form, card only), **getPayment** (trade query), **verifyPaymentNotify** (NotifyURL / ReturnURL), **refundPayment** / **capturePayment** / **cancelCapture** / **cancelRefund** (`trade/close`), and **cancelAuthorization** (`trade/cancel`).

```ts
import { createPayuniProvider } from "@paid-tw/payment-payuni";

const payuni = createPayuniProvider({
  merchantId: process.env.PAYUNI_MERCHANT_ID!,
  hashKey: process.env.PAYUNI_HASH_KEY!,
  hashIv: process.env.PAYUNI_HASH_IV!,
  sandbox: true,
});

const data = await payuni.getPayment({ merTradeNo: "ORDER-123" });
```

## createPayment — UPP form

`createPayment` returns a signed form for `/api/upp` and sends nothing to PAYUNi.
Auto-submit it from the buyer's browser; PAYUNi hosts the card page.

```ts
const form = await payuni.createPayment({
  orderId: "ORDER-123", // MerTradeNo: 1–25 of [A-Za-z0-9_-]
  amount: 100, // positive integer, TWD
  currency: "TWD",
  method: "card", // Credit=1; other methods reject with UNSUPPORTED for now
  itemDesc: "Test item",
  notifyUrl: "https://shop.example.com/payuni/notify",
  returnUrl: "https://shop.example.com/payuni/return",
  email: "buyer@example.com",
  emailLocked: true, // UsrMailFix=1
  tradeLimit: 600, // TradeLExpireSec, 60–600
});
// form = { mode: "redirect", action: ".../api/upp", method: "POST",
//          params: { MerID, Version: "2.0", EncryptInfo, HashInfo } }
```

Other UPP fields go through `params` (merged before encryption; names the adapter sets are rejected).

## getPayment — trade query

`getPayment` trusts only the encrypted payload: `HashInfo` is checked before
decrypting, the decrypted `Status` decides the result, and signed results must
match the queried merchant and order ID. `NOT_FOUND` (`QUERY03001`) is reported
only when the signed payload says so and matches the queried merchant, order ID,
and exact request timestamp; a bare, unsigned `QUERY03001` or an uncorrelated
replay rejects with `PROVIDER`, since the order may exist. Wallet transactions
(`PaymentType=1` with `AuthType` 4/5/6/8) normalize to `applepay` / `googlepay` /
`samsungpay` / `clicktopay`.

## verifyPaymentNotify — NotifyURL / ReturnURL

Both PAYUNi's server-to-server `NotifyURL` POST and browser `ReturnURL` POST carry the same `EncryptInfo` / `HashInfo` envelope:

```ts
// body: the raw form body, URLSearchParams, or a parsed object
const notify = payuni.verifyPaymentNotify(body);
if (notify.success) {
  // decrypted Status is SUCCESS and TradeStatus is 1: notify.merTradeNo / tradeNo / amount
}
// answer HTTP 200 on NotifyURL
```

`HashInfo` is checked before decrypting (`AUTH`), and decrypted `MerID` / `MerTradeNo` are validated (`VALIDATION`; unsigned outer `MerID` and `Status` are not trusted).

## trade/close & cancelAuthorization — card actions

`refundPayment` accepts either `tradeNo` directly or an `orderId` (which resolves `TradeNo` via `getPayment`). Other close/cancel actions take PAYUNi's `TradeNo` (UNi 序號). All actions accept only a verified, identity-matched, request-reconciled reply whose decrypted `Status` is `SUCCESS`:

```ts
await payuni.refundPayment({ orderId: "ORDER-123", amount: 100 }); // resolves TradeNo via getPayment
await payuni.refundPayment({ tradeNo, amount: 100 }); // direct TradeNo (no orderId needed)
await payuni.refundPayment({ orderId: "ORDER-123", tradeNo, amount: 100 }); // cross-checks both
await payuni.capturePayment({ tradeNo, amount: 100 }); // CloseType=1
await payuni.cancelCapture({ tradeNo, amount: 100 }); // CloseType=-1
await payuni.cancelRefund({ tradeNo, amount: 100 }); // CloseType=-2
await payuni.cancelAuthorization({ tradeNo }); // trade/cancel
```

`UNKNOWN` means the request may have reached PAYUNi but the outcome could not be verified (transport/stream error, non-2xx HTTP, unsigned envelope, bad `HashInfo`, not decryptable, missing/conflicting signed identifiers, missing/unmatched `RemainAmt`/`CloseAmt` delta, unbound post-mutation error, non-JSON) — query the trade before retrying. Nonexistent orders are stopped with `NOT_FOUND` (`QUERY03001`) during the pre-action query inside a per-trade lock before any mutating POST is sent; concurrent close/cancel calls for the same merchant/trade are serialized across provider instances. (Note: PAYUNi's v1.0/v2.0 responses omit request `Timestamp` on `trade/query` `SUCCESS` and `trade/close`/`trade/cancel`, so reconciliation verifies `RemainAmt`/`CloseAmt` deltas across locked pre/post queries.)

## queryGrants / queryWithdrawals — settlement queries

Adapter-specific reconciliation queries (Version `1.0`, single `YYYY-MM-DD` day within the past 30 days):

```ts
const grants = await payuni.queryGrants({ queryDate: "2026-12-17", page: 1 });
const withdrawals = await payuni.queryWithdrawals({ queryDate: "2026-12-17" });
```

Signed "no data" responses (`QUERY03002`, verified against merchant, `QueryDate`, `Timestamp`, and `Page`) return `{ queryDate, items: [] }` cleanly. Beyond 30 days rejects with `VALIDATION` (`QUERY02004`).

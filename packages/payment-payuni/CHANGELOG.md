# @paid-tw/payment-payuni

## 0.2.0

### Minor Changes

- 77c877d: feat(payuni): add `queryGrants` and `queryWithdrawals` settlement extensions

  - Add `provider.queryGrants({ queryDate, page? })` (`POST /api/trade/grant_query`, Version `1.0`) and `provider.queryWithdrawals({ queryDate })` (`POST /api/trade/withdraw_query`, Version `1.0`) as PAYUNi-specific reconciliation extensions.
  - Verify `HashInfo` before decrypting, preserve verbatim gateway error messages (`QUERY02002`/`QUERY02003`/`QUERY02004` → `VALIDATION`, `DEF01005`/`DEF01007` → `AUTH`), and return empty `items: []` on signed, correlated `QUERY03002` responses while rejecting unsigned/mismatched envelopes as `PROVIDER`.

- 31ab56a: feat(payuni): add UPP `createPayment`, `verifyPaymentNotify`, `refundPayment` / close actions, and `cancelAuthorization`

  - Extract and export AES-256-GCM / SHA-256 envelope helpers in `crypto.ts` (`payuniEncrypt`, `payuniDecrypt`, `payuniHashInfo`, `verifyPayuniHashInfo`, `payuniEnvelope`, `buildQuery`), enforcing 16-byte GCM auth tags and consistent key/IV trimming.
  - Implement `createPayment` returning a signed `POST /api/upp` browser checkout form for `method: "card"` (`Credit=1`), with input validation and `params` guardrails blocking reserved and response-only fields.
  - Implement `verifyPayuniPaymentNotify` / `provider.verifyPaymentNotify` for NotifyURL and ReturnURL payloads, verifying `HashInfo` before decrypting, enforcing signed `MerID` / `MerTradeNo`, and preserving `AuthType` wallet normalization (`applepay`, `googlepay`, `samsungpay`, `clicktopay`).
  - Implement `refundPayment` (`CloseType=2`, resolving `TradeNo` from `orderId` when omitted), `capturePayment` (`CloseType=1`), `cancelCapture` (`CloseType=-1`), `cancelRefund` (`CloseType=-2`) via `POST /api/trade/close`, plus `cancelAuthorization` via `POST /api/trade/cancel`, with pre/post reconciliation and `UNKNOWN` fail-safe on all ambiguous or unverified replies.

## 0.1.2

### Patch Changes

- 7be45bf: fix(payuni): verify `HashInfo` on query responses and read the status from the decrypted payload

  `getPayment` used to decide on the unsigned outer `Status` alone: an outer
  `QUERY03001` became `NOT_FOUND` without looking at the payload, and a response's
  `HashInfo` was never checked.

  - An `EncryptInfo` payload is accepted only when `HashInfo` matches (constant-time
    compare); a missing or wrong `HashInfo` rejects with `AUTH` before decrypting.
  - The decrypted `Status` wins over the outer one, and any signed result is bound
    to the queried `MerID` and order identifier (`MerTradeNo` / `TradeNo`).
  - `NOT_FOUND` now means the signed payload said `QUERY03001` and matched the
    queried merchant, order ID, and exact request `Timestamp`.
  - Fallback acceptance of an outer `SUCCESS` when the decrypted payload omits
    `Status` requires matching merchant/order IDs plus `TradeStatus`.
  - An outer `QUERY03001` with no encrypted payload, a cross-order paid payload,
    or a signed `QUERY03001` that fails request correlation/timestamp checks
    rejects with `PROVIDER`; other outer error codes without a payload map as
    before, and verbatim provider messages are preserved in `rawMessage`.

- 6102320: `getPayment` now tells wallets apart from a plain card. PAYUNi reports Apple Pay, Google Pay, Samsung Pay and Click to Pay as `PaymentType=1` (card) and names the wallet in `AuthType`; `method` is now `applepay` / `googlepay` / `samsungpay` / `clicktopay` for AuthType 4 / 5 / 6 / 8, and stays `card` for every other AuthType (一次付清, 分期, 紅利, 銀聯) or when AuthType is absent.

## 0.1.1

### Patch Changes

- Updated dependencies [cdc2654]
  - @paid-tw/payment@0.2.0

## 0.1.0

### Minor Changes

- 初版：PAYUNi trade query（`getPayment`）
  - AES-GCM 加解密、錯誤碼對照
  - create / refund 宣告 `UNSUPPORTED`
- MSW fixtures 與 live 測試入口（`PAYUNI_LIVE=1`）。

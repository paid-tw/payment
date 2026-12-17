# @paid-tw/payment-payuni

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

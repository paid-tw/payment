---
"@paid-tw/payment-payuni": patch
---

fix(payuni): verify `HashInfo` on query responses and read the status from the decrypted payload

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

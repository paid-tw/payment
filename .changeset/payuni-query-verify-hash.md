---
"@paid-tw/payment-payuni": patch
---

fix(payuni): verify `HashInfo` on query responses and read the status from the decrypted payload

`getPayment` used to decide on the unsigned outer `Status` alone: an outer
`QUERY03001` became `NOT_FOUND` without looking at the payload, and a response's
`HashInfo` was never checked.

- An `EncryptInfo` payload is accepted only when `HashInfo` matches (constant-time
  compare); a missing or wrong `HashInfo` rejects with `AUTH` before decrypting.
- The decrypted `Status` wins over the outer one, so `NOT_FOUND` now means the
  signed payload said `QUERY03001` (and matched the queried merchant, order ID,
  and timestamp).
- Fallback acceptance of an outer `SUCCESS` when the decrypted payload omits
  `Status` now requires authenticated order data (`MerID` match when present,
  plus order identifier and `TradeStatus`).
- An outer `QUERY03001` with no encrypted payload, or a signed `QUERY03001`
  that fails request correlation/freshness checks, rejects with `PROVIDER`
  (`rawCode` stays `QUERY03001`): it cannot be told apart from a forged,
  replayed, or truncated response. Other outer error codes without a payload map
  as before.

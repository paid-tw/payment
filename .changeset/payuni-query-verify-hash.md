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
  signed payload said `QUERY03001`.
- An outer `QUERY03001` with no encrypted payload rejects with `PROVIDER`
  (`rawCode` stays `QUERY03001`): it cannot be told apart from a forged or
  truncated response. Other outer error codes without a payload map as before.

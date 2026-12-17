---
"@paid-tw/payment-payuni": minor
---

feat(payuni): add `queryGrants` and `queryWithdrawals` settlement extensions

- Add `provider.queryGrants({ queryDate, page? })` (`POST /api/trade/grant_query`, Version `1.0`) and `provider.queryWithdrawals({ queryDate })` (`POST /api/trade/withdraw_query`, Version `1.0`) as PAYUNi-specific reconciliation extensions.
- Verify `HashInfo` before decrypting, preserve verbatim gateway error messages (`QUERY02002`/`QUERY02003`/`QUERY02004` → `VALIDATION`, `DEF01005`/`DEF01007` → `AUTH`), and return empty `items: []` on signed, correlated `QUERY03002` responses while rejecting unsigned/mismatched envelopes as `PROVIDER`.

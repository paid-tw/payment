---
"@paid-tw/payment-payuni": minor
---

feat(payuni): add UPP `createPayment`, `verifyPaymentNotify`, `refundPayment` / close actions, and `cancelAuthorization`

- Extract and export AES-256-GCM / SHA-256 envelope helpers in `crypto.ts` (`payuniEncrypt`, `payuniDecrypt`, `payuniHashInfo`, `verifyPayuniHashInfo`, `payuniEnvelope`, `buildQuery`), enforcing 16-byte GCM auth tags and consistent key/IV trimming.
- Implement `createPayment` returning a signed `POST /api/upp` browser checkout form for `method: "card"` (`Credit=1`), with input validation and `params` guardrails blocking reserved and response-only fields.
- Implement `verifyPayuniPaymentNotify` / `provider.verifyPaymentNotify` for NotifyURL and ReturnURL payloads, verifying `HashInfo` before decrypting, enforcing signed `MerID` / `MerTradeNo`, and preserving `AuthType` wallet normalization (`applepay`, `googlepay`, `samsungpay`, `clicktopay`).
- Implement `refundPayment` (`CloseType=2`, resolving `TradeNo` from `orderId` when omitted), `capturePayment` (`CloseType=1`), `cancelCapture` (`CloseType=-1`), `cancelRefund` (`CloseType=-2`) via `POST /api/trade/close`, plus `cancelAuthorization` via `POST /api/trade/cancel`, with pre/post reconciliation and `UNKNOWN` fail-safe on all ambiguous or unverified replies.

---
"@paid-tw/payment-payuni": patch
---

`getPayment` now tells wallets apart from a plain card. PAYUNi reports Apple Pay, Google Pay, Samsung Pay and Click to Pay as `PaymentType=1` (card) and names the wallet in `AuthType`; `method` is now `applepay` / `googlepay` / `samsungpay` / `clicktopay` for AuthType 4 / 5 / 6 / 8, and stays `card` for every other AuthType (一次付清, 分期, 紅利, 銀聯) or when AuthType is absent.

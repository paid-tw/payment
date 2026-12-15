# `@paid-tw/payment-payuni`

PAYUNi 統一金流 adapter for [`@paid-tw/payment`](../payment).

Currently implements **getPayment** (trade query). create/refund declare `UNSUPPORTED`.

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

`getPayment` trusts only the encrypted payload: `HashInfo` is checked before
decrypting, the decrypted `Status` decides the result, and signed results must
match the queried merchant and order ID. `NOT_FOUND` (`QUERY03001`) is reported
only when the signed payload says so and matches the queried merchant, order ID,
and exact request timestamp; a bare, unsigned `QUERY03001` or an uncorrelated
replay rejects with `PROVIDER`, since the order may exist.

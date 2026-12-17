import { describe, expect, it } from "vitest";
import { createPayuniProvider } from "../provider.js";
import { isPaymentError, PaymentError } from "@paid-tw/payment";

/**
 * Live trade-query against the real PAYUNi sandbox. Skipped unless
 * PAYUNI_LIVE=1 so the normal/CI suite stays offline and deterministic.
 *
 *   PAYUNI_LIVE=1 \
 *   PAYUNI_MERCHANT_ID=... PAYUNI_HASH_KEY=... PAYUNI_HASH_IV=... \
 *   PAYUNI_QUERY_ID=ORDER-123 \
 *   npm run test -- live
 *
 * Use it to re-record field-exact fixtures: run with PAID_DEBUG=1 and copy the
 * decrypted payload into fixtures.ts.
 */
const live = process.env.PAYUNI_LIVE === "1";

const LIVE_OPTS = { retry: 2, timeout: 30_000 } as const;

describe.skipIf(!live)("PAYUNi live trade-query (sandbox)", () => {
  const provider = createPayuniProvider({
    merchantId: process.env.PAYUNI_MERCHANT_ID,
    hashKey: process.env.PAYUNI_HASH_KEY,
    hashIv: process.env.PAYUNI_HASH_IV,
    sandbox: true,
  });

  it(
    "queries an order — returns normalized data for PAYUNI_QUERY_ID, or signed NOT_FOUND",
    LIVE_OPTS,
    async () => {
      const explicitId = process.env.PAYUNI_QUERY_ID;
      if (!explicitId) {
        const err = await provider
          .getPayment({ merTradeNo: `paidnope${Math.floor(Date.now() / 1000)}` })
          .then(
            () => {
              throw new Error("expected generated nonexistent MerTradeNo to reject with NOT_FOUND");
            },
            (e) => e,
          );
        expect(isPaymentError(err)).toBe(true);
        const paymentErr = err as PaymentError;
        expect(paymentErr.code).toBe("NOT_FOUND");
        expect(paymentErr.rawCode).toBe("QUERY03001");
        if (process.env.PAID_DEBUG === "1") {
          console.error("[payuni] live query error:", paymentErr.toJSON());
        }
        return;
      }

      try {
        const data = await provider.getPayment({ merTradeNo: explicitId });
        expect(typeof data.status).toBe("string");
        expect(data.merTradeNo ?? data.tradeNo).toBeTruthy();
      } catch (err) {
        expect(isPaymentError(err)).toBe(true);
        const paymentErr = err as PaymentError;
        // Rejections for an explicit ID must still only pass on signed NOT_FOUND,
        // never on AUTH or unverified PROVIDER failures.
        expect(paymentErr.code).toBe("NOT_FOUND");
        expect(paymentErr.rawCode).toBe("QUERY03001");
        if (process.env.PAID_DEBUG === "1") {
          console.error("[payuni] live query error:", paymentErr.toJSON());
        }
      }
    },
  );

  it("queries by nonexistent tradeNo -> signed QUERY03001 (NOT_FOUND)", LIVE_OPTS, async () => {
    const err = await provider.getPayment({ tradeNo: "1700000000000000001" }).then(
      () => {
        throw new Error("expected nonexistent TradeNo to reject with NOT_FOUND");
      },
      (e) => e,
    );
    expect(isPaymentError(err)).toBe(true);
    expect((err as PaymentError).code).toBe("NOT_FOUND");
    expect((err as PaymentError).rawCode).toBe("QUERY03001");
  });

  it("rejects overlong MerTradeNo -> signed QUERY02003 (VALIDATION)", LIVE_OPTS, async () => {
    const err = await provider.getPayment({ merTradeNo: "A".repeat(40) }).then(
      () => {
        throw new Error("expected overlong MerTradeNo to reject with VALIDATION");
      },
      (e) => e,
    );
    expect(isPaymentError(err)).toBe(true);
    expect((err as PaymentError).code).toBe("VALIDATION");
    expect((err as PaymentError).rawCode).toBe("QUERY02003");
  });

  it(
    "rejects invalid characters in MerTradeNo -> signed QUERY02004 (VALIDATION)",
    LIVE_OPTS,
    async () => {
      const err = await provider.getPayment({ merTradeNo: "BAD!@#$" }).then(
        () => {
          throw new Error("expected invalid MerTradeNo to reject with VALIDATION");
        },
        (e) => e,
      );
      expect(isPaymentError(err)).toBe(true);
      expect((err as PaymentError).code).toBe("VALIDATION");
      expect((err as PaymentError).rawCode).toBe("QUERY02004");
    },
  );

  it("rejects wrong HashKey with real MerID -> AUTH", LIVE_OPTS, async () => {
    const badKeyProvider = createPayuniProvider({
      merchantId: process.env.PAYUNI_MERCHANT_ID,
      hashKey: "0".repeat(32),
      hashIv: process.env.PAYUNI_HASH_IV,
      sandbox: true,
    });
    const err = await badKeyProvider
      .getPayment({ merTradeNo: `paidnope${Math.floor(Date.now() / 1000)}` })
      .then(
        () => {
          throw new Error("expected wrong HashKey to reject with AUTH");
        },
        (e) => e,
      );
    expect(isPaymentError(err)).toBe(true);
    expect((err as PaymentError).code).toBe("AUTH");
  });

  it("rejects unknown MerID -> DEF01005 (AUTH)", LIVE_OPTS, async () => {
    const unknownMerchantProvider = createPayuniProvider({
      merchantId: "TESTMER01",
      hashKey: process.env.PAYUNI_HASH_KEY,
      hashIv: process.env.PAYUNI_HASH_IV,
      sandbox: true,
    });
    const err = await unknownMerchantProvider
      .getPayment({ merTradeNo: `paidnope${Math.floor(Date.now() / 1000)}` })
      .then(
        () => {
          throw new Error("expected unknown MerID to reject with AUTH");
        },
        (e) => e,
      );
    expect(isPaymentError(err)).toBe(true);
    expect((err as PaymentError).code).toBe("AUTH");
    expect((err as PaymentError).rawCode).toBe("DEF01005");
  });

  it(
    "back-to-back same-order queries across provider instances both return signed NOT_FOUND",
    LIVE_OPTS,
    async () => {
      const id = `paidb2b${Math.floor(Date.now() / 1000)}`;
      const p1 = createPayuniProvider({
        merchantId: process.env.PAYUNI_MERCHANT_ID,
        hashKey: process.env.PAYUNI_HASH_KEY,
        hashIv: process.env.PAYUNI_HASH_IV,
        sandbox: true,
      });
      const p2 = createPayuniProvider({
        merchantId: process.env.PAYUNI_MERCHANT_ID,
        hashKey: process.env.PAYUNI_HASH_KEY,
        hashIv: process.env.PAYUNI_HASH_IV,
        sandbox: true,
      });
      const [r1, r2] = await Promise.all([
        p1.getPayment({ merTradeNo: id }).catch((e) => e),
        p2.getPayment({ merTradeNo: id }).catch((e) => e),
      ]);
      for (const err of [r1, r2]) {
        expect(isPaymentError(err)).toBe(true);
        expect((err as PaymentError).code).toBe("NOT_FOUND");
        expect((err as PaymentError).rawCode).toBe("QUERY03001");
      }
    },
  );

  it(
    "trade/close (refund, capture, cancelCapture, cancelRefund) on nonexistent TradeNo -> QUERY03001 (NOT_FOUND before mutating)",
    LIVE_OPTS,
    async () => {
      const target = { tradeNo: "1700000000000000001", amount: 100 };
      const results = await Promise.all([
        provider.refundPayment(target).catch((e) => e),
        provider.capturePayment(target).catch((e) => e),
        provider.cancelCapture(target).catch((e) => e),
        provider.cancelRefund(target).catch((e) => e),
      ]);
      for (const err of results) {
        expect(isPaymentError(err)).toBe(true);
        expect((err as PaymentError).code).toBe("NOT_FOUND");
        expect((err as PaymentError).rawCode).toBe("QUERY03001");
      }
    },
  );

  it(
    "trade/cancel (cancelAuthorization) on nonexistent TradeNo -> QUERY03001 (NOT_FOUND before mutating)",
    LIVE_OPTS,
    async () => {
      const err = await provider
        .cancelAuthorization({ tradeNo: "1700000000000000001" })
        .catch((e) => e);
      expect(isPaymentError(err)).toBe(true);
      expect((err as PaymentError).code).toBe("NOT_FOUND");
      expect((err as PaymentError).rawCode).toBe("QUERY03001");
    },
  );

  it(
    "trade/grant_query & trade/withdraw_query today -> empty or items; >30d -> QUERY02004 (VALIDATION)",
    LIVE_OPTS,
    async () => {
      const now = Date.now();
      const today = new Date(now).toISOString().slice(0, 10);
      const old40 = new Date(now - 40 * 86400_000).toISOString().slice(0, 10);

      const grants = await provider.queryGrants({ queryDate: today, page: 1 });
      expect(grants.queryDate).toBe(today);
      expect(Array.isArray(grants.items)).toBe(true);

      const withdrawals = await provider.queryWithdrawals({ queryDate: today });
      expect(withdrawals.queryDate).toBe(today);
      expect(Array.isArray(withdrawals.items)).toBe(true);

      for (const err of await Promise.all([
        provider.queryGrants({ queryDate: old40 }).catch((e) => e),
        provider.queryWithdrawals({ queryDate: old40 }).catch((e) => e),
      ])) {
        expect(isPaymentError(err)).toBe(true);
        expect((err as PaymentError).code).toBe("VALIDATION");
        expect((err as PaymentError).rawCode).toBe("QUERY02004");
      }
    },
  );
});

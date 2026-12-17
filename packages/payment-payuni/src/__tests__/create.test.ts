import { describe, expect, it } from "vitest";
import { isPaymentError, PaymentError } from "@paid-tw/payment";
import { BASE, IV, KEY, MERCHANT, payuniDecrypt, payuniHashInfo, testProvider } from "./server.js";
import type { PayuniCreatePaymentInput } from "../provider.js";

const base: PayuniCreatePaymentInput = {
  amount: 100,
  currency: "TWD",
  method: "card",
  orderId: "ORDER-123",
  itemDesc: "Test item",
  notifyUrl: "https://shop.example.com/payuni/notify",
  returnUrl: "https://shop.example.com/payuni/return",
};

const fieldsOf = (encryptInfo: string) =>
  Object.fromEntries(new URLSearchParams(payuniDecrypt(encryptInfo)).entries());

const reject = (input: Partial<PayuniCreatePaymentInput>) =>
  testProvider()
    .createPayment({ ...base, ...input })
    .then(
      () => undefined,
      (e: unknown) => e as PaymentError,
    );

describe("PAYUNi createPayment — UPP form", () => {
  it("returns a browser form for /api/upp with the four outer fields", async () => {
    const form = await testProvider().createPayment(base);

    expect(form.mode).toBe("redirect");
    expect(form.method).toBe("POST");
    expect(form.action).toBe(`${BASE}/api/upp`);
    expect(Object.keys(form.params).sort()).toEqual([
      "EncryptInfo",
      "HashInfo",
      "MerID",
      "Version",
    ]);
    expect(form.params.MerID).toBe(MERCHANT);
    expect(form.params.Version).toBe("2.0");
    expect(form.params.HashInfo).toBe(payuniHashInfo(form.params.EncryptInfo, KEY, IV));
  });

  it("encrypts the order fields, card only (Credit=1)", async () => {
    const form = await testProvider().createPayment({
      ...base,
      email: "buyer@example.com",
      emailLocked: true,
      tradeLimit: 600,
      lang: "zh-tw",
    });
    const fields = fieldsOf(form.params.EncryptInfo);

    expect(fields).toMatchObject({
      MerID: MERCHANT,
      MerTradeNo: "ORDER-123",
      TradeAmt: "100",
      ProdDesc: "Test item",
      UsrMail: "buyer@example.com",
      UsrMailFix: "1",
      NotifyURL: "https://shop.example.com/payuni/notify",
      ReturnURL: "https://shop.example.com/payuni/return",
      TradeLExpireSec: "600",
      Lang: "zh-tw",
      Credit: "1",
    });
    expect(fields.Timestamp).toMatch(/^\d+$/);
  });

  it("leaves optional fields out instead of sending empty values", async () => {
    const form = await testProvider().createPayment({
      amount: 50,
      currency: "TWD",
      method: "card",
      orderId: "ORDER-9",
    });
    const fields = fieldsOf(form.params.EncryptInfo);

    expect(Object.keys(fields).sort()).toEqual(
      ["Credit", "MerID", "MerTradeNo", "ProdDesc", "Timestamp", "TradeAmt"].sort(),
    );
    expect(fields.ProdDesc).toBe("ORDER-9");
  });

  it("passes extra UPP fields through params and drops undefined values", async () => {
    const form = await testProvider().createPayment({
      ...base,
      params: { Foo: "bar", N: 2, Omitted: undefined },
    });
    const fields = fieldsOf(form.params.EncryptInfo);
    expect(fields.Foo).toBe("bar");
    expect(fields.N).toBe("2");
    expect(fields.Omitted).toBeUndefined();
  });

  it("cannot produce a form accepted by verifyPaymentNotify", async () => {
    const provider = testProvider();
    const form = await provider.createPayment(base);
    expect(() => provider.verifyPaymentNotify(form.params)).toThrow(PaymentError);
    try {
      provider.verifyPaymentNotify(form.params);
    } catch (err) {
      expect((err as PaymentError).code).toBe("VALIDATION");
    }
  });
});

describe("PAYUNi createPayment — validation (no network)", () => {
  it("rejects a currency other than TWD", async () => {
    expect((await reject({ currency: "USD" }))?.code).toBe("VALIDATION");
  });

  it("rejects methods it does not map yet as UNSUPPORTED", async () => {
    const err = await reject({ method: "atm" });
    expect(isPaymentError(err)).toBe(true);
    expect(err?.code).toBe("UNSUPPORTED");
  });

  it.each(["", "A".repeat(26), "ORDER 1", "訂單1"])("rejects MerTradeNo %j", async (orderId) => {
    expect((await reject({ orderId }))?.code).toBe("VALIDATION");
  });

  it("rejects omitted or non-string MerTradeNo instead of coercing to 'undefined'", async () => {
    expect((await reject({ orderId: undefined as unknown as string }))?.code).toBe("VALIDATION");
    expect((await reject({ orderId: 12345 as unknown as string }))?.code).toBe("VALIDATION");
  });

  it.each([0, -1, 10.5, Number.NaN])("rejects amount %s", async (amount) => {
    expect((await reject({ amount }))?.code).toBe("VALIDATION");
  });

  it.each([59, 601, 120.5])("rejects tradeLimit %s", async (tradeLimit) => {
    expect((await reject({ tradeLimit }))?.code).toBe("VALIDATION");
  });

  it.each([
    "MerTradeNo",
    "mertradeno",
    "TradeAmt",
    "Credit",
    "UsrMail",
    "Version",
    "Timestamp",
    "Status",
    "status",
    "TradeStatus",
    "tradeStatus",
    "TradeNo",
    "PaymentType",
    "AuthCode",
    "CloseStatus",
    "RefundStatus",
    "RemainAmt",
    "Result",
    "result",
    "PageInfo",
    "_x",
    "a-b",
    "constructor",
    "prototype",
  ])("rejects params.%s", async (name) => {
    expect((await reject({ params: { [name]: "1" } }))?.code).toBe("VALIDATION");
  });

  it("rejects a non-finite number in params", async () => {
    expect((await reject({ params: { Foo: Number.POSITIVE_INFINITY } }))?.code).toBe("VALIDATION");
  });

  it("rejects with AUTH when credentials are missing or invalid length", async () => {
    const err = await testProvider({ hashKey: undefined })
      .createPayment(base)
      .then(
        () => undefined,
        (e: unknown) => e as PaymentError,
      );
    expect(err?.code).toBe("AUTH");

    const badLenErr = await testProvider({ hashKey: "short-key" })
      .createPayment(base)
      .then(
        () => undefined,
        (e: unknown) => e as PaymentError,
      );
    expect(badLenErr?.code).toBe("AUTH");

    const badIvErr = await testProvider({ hashIv: "short-iv-12b" })
      .createPayment(base)
      .then(
        () => undefined,
        (e: unknown) => e as PaymentError,
      );
    expect(badIvErr?.code).toBe("AUTH");
  });
});

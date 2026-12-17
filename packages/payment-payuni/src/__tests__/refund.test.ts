import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPaymentError, PaymentError } from "@paid-tw/payment";
import {
  BASE,
  MERCHANT,
  parseRequest,
  payError,
  server,
  signedEnvelope,
  testProvider,
} from "./server.js";

const CLOSE_URL = `${BASE}/api/trade/close`;
const CANCEL_URL = `${BASE}/api/trade/cancel`;

/** Decrypted reply to an accepted refund; the sandbox answered 處理成功. */
const CLOSE_OK = `Status=SUCCESS&Message=${encodeURIComponent("處理成功")}&MerID=${MERCHANT}&TradeNo=UNI20260630000001&CloseType=2`;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a PaymentError");
    },
    (e: unknown) => e as PaymentError,
  );

describe("PAYUNi trade/close actions — refundPayment, capturePayment, cancelCapture, cancelRefund", () => {
  it("refundPayment sends Version 1.0 with TradeNo, CloseType 2 and the amount", async () => {
    let captured: ReturnType<typeof parseRequest> | undefined;
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK));
      }),
    );

    const result = await testProvider().refundPayment({
      orderId: "ORDER-123",
      tradeNo: "UNI20260630000001",
      amount: 100,
    });

    expect(captured?.merId).toBe(MERCHANT);
    expect(captured?.version).toBe("1.0");
    expect(captured?.params).toMatchObject({
      MerID: MERCHANT,
      TradeNo: "UNI20260630000001",
      CloseType: "2",
      TradeAmt: "100",
    });
    expect(captured?.params.Timestamp).toMatch(/^\d+$/);
    expect(result).toMatchObject({
      tradeNo: "UNI20260630000001",
      status: "SUCCESS",
      message: "處理成功",
    });
  });

  it.each([
    ["capturePayment", "1"],
    ["cancelCapture", "-1"],
    ["cancelRefund", "-2"],
  ] as const)("%s sends CloseType=%s to trade/close", async (method, closeType) => {
    let captured: ReturnType<typeof parseRequest> | undefined;
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=${closeType}`,
          ),
        );
      }),
    );

    const result = await testProvider()[method]({ tradeNo: "UNI1", amount: 50 });
    expect(captured?.version).toBe("1.0");
    expect(captured?.params).toMatchObject({
      MerID: MERCHANT,
      TradeNo: "UNI1",
      CloseType: closeType,
      TradeAmt: "50",
    });
    expect(result.status).toBe("SUCCESS");
  });

  it("maps signed CLOSE03001 to NOT_FOUND when MerID, TradeNo, and CloseType match", async () => {
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CLOSE03001",
            `Status=CLOSE03001&Message=處理失敗，查無符合訂單&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    const err = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(err.code).toBe("NOT_FOUND");
    expect(err.rawCode).toBe("CLOSE03001");
    expect(err.rawMessage).toBe("處理失敗，查無符合訂單");
  });

  it("rejects unsigned or mismatched CLOSE03001 with PROVIDER/UNKNOWN rather than NOT_FOUND", async () => {
    server.use(http.post(CLOSE_URL, () => HttpResponse.json(payError("CLOSE03001", "not found"))));
    const unsignedErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(unsignedErr.code).toBe("PROVIDER");

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CLOSE03001",
            `Status=CLOSE03001&Message=查無&MerID=${MERCHANT}&TradeNo=OTHER&CloseType=2`,
          ),
        ),
      ),
    );
    const mismatchErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(mismatchErr.code).toBe("UNKNOWN");
  });

  it("maps CLOSE02xxx to VALIDATION and DEF01005/DEF01007 to AUTH", async () => {
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CLOSE02015",
            `Status=CLOSE02015&Message=執行類別，數值錯誤&MerID=${MERCHANT}`,
          ),
        ),
      ),
    );
    const valErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(valErr.code).toBe("VALIDATION");
    expect(valErr.rawCode).toBe("CLOSE02015");

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope("DEF01007", `Status=DEF01007&Message=Hash比對不符合&MerID=${MERCHANT}`),
        ),
      ),
    );
    const authErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(authErr.code).toBe("AUTH");
  });

  it("maps other decrypted error Status to PROVIDER with rawCode", async () => {
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(signedEnvelope("CLOSE03009", "Status=CLOSE03009&Message=rejected")),
      ),
    );
    const err = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(isPaymentError(err)).toBe(true);
    expect(err.code).toBe("PROVIDER");
    expect(err.rawCode).toBe("CLOSE03009");
  });

  it("rejects identity-mismatched SUCCESS payload as UNKNOWN", async () => {
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope("SUCCESS", "Status=SUCCESS&Message=ok&MerID=OTHERMER&TradeNo=UNI1"),
        ),
      ),
    );
    const wrongMer = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(wrongMer.code).toBe("UNKNOWN");

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=1`,
          ),
        ),
      ),
    );
    const wrongCloseType = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(wrongCloseType.code).toBe("UNKNOWN");
  });

  it("does not report success from an unsigned outer SUCCESS or empty envelope (UNKNOWN)", async () => {
    server.use(http.post(CLOSE_URL, () => HttpResponse.json({ Status: "SUCCESS" })));
    const err = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(err.code).toBe("UNKNOWN");
  });

  it("treats a reply it cannot verify, decrypt, or parse Status from as UNKNOWN", async () => {
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json({ ...signedEnvelope("SUCCESS", CLOSE_OK), HashInfo: "0".repeat(64) }),
      ),
    );
    expect(
      (await fail(testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 })))
        .code,
    ).toBe("UNKNOWN");

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json({ ...signedEnvelope("SUCCESS", CLOSE_OK), EncryptInfo: "zz" }),
      ),
    );
    // Replace HashInfo for the corrupt EncryptInfo so decrypt runs and fails
    const { payuniHashInfo } = await import("../crypto.js");
    const { KEY, IV } = await import("./server.js");
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: "zz",
          HashInfo: payuniHashInfo("zz", KEY, IV),
        }),
      ),
    );
    expect(
      (await fail(testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 })))
        .code,
    ).toBe("UNKNOWN");

    server.use(
      http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", "Message=x"))),
    );
    expect(
      (await fail(testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 })))
        .code,
    ).toBe("UNKNOWN");
  });

  it("treats a non-JSON or array reply as UNKNOWN", async () => {
    server.use(http.post(CLOSE_URL, () => new HttpResponse("<html>", { status: 200 })));
    expect(
      (await fail(testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 })))
        .code,
    ).toBe("UNKNOWN");

    server.use(http.post(CLOSE_URL, () => HttpResponse.json(["bad"])));
    expect(
      (await fail(testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 })))
        .code,
    ).toBe("UNKNOWN");
  });

  it("maps unsigned error Status accurately (CLOSE02010 -> VALIDATION, DEF01005 -> AUTH, else PROVIDER)", async () => {
    server.use(
      http.post(CLOSE_URL, () => HttpResponse.json(payError("CLOSE02010", "未有請退款金額"))),
    );
    const valErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(valErr.code).toBe("VALIDATION");

    server.use(http.post(CLOSE_URL, () => HttpResponse.json(payError("DEF01005", "查無商店"))));
    const authErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(authErr.code).toBe("AUTH");

    server.use(http.post(CLOSE_URL, () => HttpResponse.json(payError("ERR02", "bad"))));
    const provErr = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(provErr.code).toBe("PROVIDER");
    expect(provErr.rawCode).toBe("ERR02");
  });

  it("wraps HTTP and transport failures", async () => {
    server.use(http.post(CLOSE_URL, () => new HttpResponse("oops", { status: 502 })));
    const http502 = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(http502.code).toBe("PROVIDER");
    expect(http502.rawCode).toBe("502");

    server.use(http.post(CLOSE_URL, () => HttpResponse.error()));
    const network = await fail(
      testProvider().refundPayment({ orderId: "o", tradeNo: "UNI1", amount: 100 }),
    );
    expect(network.code).toBe("NETWORK");
  });

  it("logs raw and decrypted payloads when PAID_DEBUG=1", async () => {
    server.use(http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK))));
    vi.stubEnv("PAID_DEBUG", "1");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await testProvider().refundPayment({
        orderId: "ORDER-123",
        tradeNo: "UNI20260630000001",
        amount: 100,
      });
      expect(spy).toHaveBeenCalledWith("[payuni] trade/close decrypted:", CLOSE_OK);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { tradeNo: "", amount: 100 },
    { tradeNo: "   ", amount: 100 },
    { tradeNo: "UNI1", amount: 0 },
    { tradeNo: "UNI1", amount: 10.5 },
  ])("rejects %o before sending (VALIDATION)", async ({ tradeNo, amount }) => {
    const err = await fail(testProvider().refundPayment({ orderId: "o", tradeNo, amount }));
    expect(err.code).toBe("VALIDATION");
  });
});

describe("PAYUNi cancelAuthorization — trade/cancel", () => {
  it("sends Version 1.0 with TradeNo only", async () => {
    let captured: ReturnType<typeof parseRequest> | undefined;
    server.use(
      http.post(CANCEL_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope("SUCCESS", `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1`),
        );
      }),
    );

    const result = await testProvider().cancelAuthorization({ tradeNo: "UNI1" });

    expect(captured?.version).toBe("1.0");
    expect(Object.keys(captured?.params ?? {}).sort()).toEqual(["MerID", "Timestamp", "TradeNo"]);
    expect(result.status).toBe("SUCCESS");
  });

  it("maps signed CANCEL03001 to NOT_FOUND", async () => {
    server.use(
      http.post(CANCEL_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CANCEL03001",
            `Status=CANCEL03001&Message=取消授權失敗，查無符合訂單&MerID=${MERCHANT}&TradeNo=UNI1`,
          ),
        ),
      ),
    );
    const err = await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.rawCode).toBe("CANCEL03001");
  });

  it("rejects without a tradeNo (VALIDATION)", async () => {
    const err = await fail(testProvider().cancelAuthorization({ tradeNo: "" }));
    expect(err.code).toBe("VALIDATION");
  });
});

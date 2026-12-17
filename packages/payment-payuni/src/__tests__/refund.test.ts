import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPaymentError, PaymentError } from "@paid-tw/payment";
import {
  BASE,
  IV,
  KEY,
  MERCHANT,
  parseRequest,
  payError,
  paySuccess,
  payuniHashInfo,
  QUERY_URL,
  server,
  signedEnvelope,
  testProvider,
} from "./server.js";
import { queryNotFoundPayload } from "./fixtures.js";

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

function queryTradePayload(fields: Record<string, string>) {
  return JSON.stringify({
    Status: "SUCCESS",
    Message: "Success",
    MerID: MERCHANT,
    Result: [
      {
        MerID: MERCHANT,
        MerTradeNo: "ORDER-123",
        TradeNo: "UNI20260630000001",
        TradeStatus: "1",
        TradeAmt: "100",
        PaymentType: "1",
        ...fields,
      },
    ],
  });
}

function registerExistingTradeHandler(
  initialFields: Record<string, string> = { RemainAmt: "100" },
) {
  server.use(
    http.post(QUERY_URL, () =>
      HttpResponse.json(paySuccess(queryTradePayload({ TradeNo: "UNI1", ...initialFields }))),
    ),
  );
}

function registerNonexistentQueryHandler() {
  server.use(
    http.post(QUERY_URL, async ({ request }) => {
      const { merId, params } = parseRequest(await request.text());
      return HttpResponse.json(
        signedEnvelope(
          "QUERY03001",
          queryNotFoundPayload({
            merId: merId ?? "",
            merTradeNo: params.MerTradeNo,
            tradeNo: params.TradeNo,
            timestamp: params.Timestamp ?? "",
          }),
        ),
      );
    }),
  );
}

describe("PAYUNi trade/close actions — refundPayment, capturePayment, cancelCapture, cancelRefund", () => {
  it("refundPayment resolves tradeNo from orderId and reconciles pre/post RemainAmt", async () => {
    let queryCalls = 0;
    let captured: ReturnType<typeof parseRequest> | undefined;

    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        queryCalls++;
        const { params } = parseRequest(await request.text());
        if (queryCalls === 1) {
          expect(params.MerTradeNo).toBe("ORDER-123");
          return HttpResponse.json(
            paySuccess(queryTradePayload({ CloseStatus: "2", RemainAmt: "100", RefundAmt: "0" })),
          );
        }
        expect(params.TradeNo).toBe("UNI20260630000001");
        if (queryCalls === 2) {
          return HttpResponse.json(
            paySuccess(queryTradePayload({ CloseStatus: "2", RemainAmt: "100", RefundAmt: "0" })),
          );
        }
        return HttpResponse.json(
          paySuccess(
            queryTradePayload({
              CloseStatus: "2",
              RefundStatus: "2",
              RemainAmt: "0",
              RefundAmt: "100",
            }),
          ),
        );
      }),
      http.post(CLOSE_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK));
      }),
    );

    const result = await testProvider().refundPayment({
      orderId: "ORDER-123",
      amount: 100,
    });

    expect(queryCalls).toBe(3);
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

  it("refundPayment accepts tradeNo alone without orderId", async () => {
    let queryCalls = 0;
    server.use(
      http.post(QUERY_URL, () => {
        queryCalls++;
        return HttpResponse.json(
          paySuccess(
            queryTradePayload(queryCalls === 1 ? { RemainAmt: "100" } : { RemainAmt: "0" }),
          ),
        );
      }),
      http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK))),
    );

    const res = await testProvider().refundPayment({
      tradeNo: "UNI20260630000001",
      amount: 100,
    });
    expect(queryCalls).toBe(2);
    expect(res.status).toBe("SUCCESS");
  });

  it("reconciles subsequent partial refunds and cancelRefund via RemainAmt even when RefundAmt reflects only the latest record", async () => {
    let refundQueries = 0;
    server.use(
      http.post(QUERY_URL, () => {
        refundQueries++;
        // First refund of 30 already settled (RemainAmt=70, RefundAmt=30);
        // second partial refund of 20 drops RemainAmt to 50 and RefundAmt reports 20.
        return HttpResponse.json(
          paySuccess(
            queryTradePayload({
              TradeNo: "UNI1",
              ...(refundQueries === 1
                ? { RemainAmt: "70", RefundAmt: "30" }
                : { RemainAmt: "50", RefundAmt: "20" }),
            }),
          ),
        );
      }),
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    expect((await testProvider().refundPayment({ tradeNo: "UNI1", amount: 20 })).status).toBe(
      "SUCCESS",
    );

    // Cancel-refund retains RefundAmt=20 (RefundStatus=3) while RemainAmt increases 50 -> 70
    let cancelQueries = 0;
    server.use(
      http.post(QUERY_URL, () => {
        cancelQueries++;
        return HttpResponse.json(
          paySuccess(
            queryTradePayload({
              TradeNo: "UNI1",
              ...(cancelQueries === 1
                ? { RemainAmt: "50", RefundAmt: "20", RefundStatus: "2" }
                : { RemainAmt: "70", RefundAmt: "20", RefundStatus: "3" }),
            }),
          ),
        );
      }),
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=-2`,
          ),
        ),
      ),
    );
    expect((await testProvider().cancelRefund({ tradeNo: "UNI1", amount: 20 })).status).toBe(
      "SUCCESS",
    );
  });

  it("serializes overlapping refunds for the same trade across provider instances", async () => {
    let remainAmt = 100;
    let inFlightClose = 0;
    let maxConcurrentClose = 0;

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(
          paySuccess(queryTradePayload({ TradeNo: "UNI-SER", RemainAmt: String(remainAmt) })),
        ),
      ),
      http.post(CLOSE_URL, async ({ request }) => {
        inFlightClose++;
        maxConcurrentClose = Math.max(maxConcurrentClose, inFlightClose);
        const amt = Number(parseRequest(await request.text()).params.TradeAmt);
        await new Promise((r) => setTimeout(r, 15));
        remainAmt -= amt;
        inFlightClose--;
        return HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI-SER&CloseType=2`,
          ),
        );
      }),
    );

    const p1 = testProvider();
    const p2 = testProvider();
    const [r1, r2] = await Promise.all([
      p1.refundPayment({ tradeNo: "UNI-SER", amount: 50 }),
      p2.refundPayment({ tradeNo: "UNI-SER", amount: 50 }),
    ]);

    expect(r1.status).toBe("SUCCESS");
    expect(r2.status).toBe("SUCCESS");
    expect(remainAmt).toBe(0);
    expect(maxConcurrentClose).toBe(1);
  });

  it("refundPayment cross-checks orderId against tradeNo when both are supplied and snapshots amount before await", async () => {
    let queryCalls = 0;
    let sentAmt: string | undefined;
    const req = { orderId: "ORDER-123", tradeNo: "UNI20260630000001", amount: 50 };

    server.use(
      http.post(QUERY_URL, () => {
        queryCalls++;
        if (queryCalls === 1) {
          req.amount = 999; // mutate in flight during lookup
          return HttpResponse.json(paySuccess(queryTradePayload({ RemainAmt: "100" })));
        }
        return HttpResponse.json(paySuccess(queryTradePayload({ RemainAmt: "50" })));
      }),
      http.post(CLOSE_URL, async ({ request }) => {
        sentAmt = parseRequest(await request.text()).params.TradeAmt;
        return HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK));
      }),
    );

    const ok = await testProvider().refundPayment(req);
    expect(ok.status).toBe("SUCCESS");
    expect(sentAmt).toBe("50");

    // Wrong orderId paired with existing tradeNo -> VALIDATION before sending trade/close
    let closeCalled = false;
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(paySuccess(queryTradePayload({ RemainAmt: "100" }))),
      ),
      http.post(CLOSE_URL, () => {
        closeCalled = true;
        return HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK));
      }),
    );
    const mismatchErr = await fail(
      testProvider().refundPayment({
        orderId: "ORDER-WRONG",
        tradeNo: "UNI20260630000001",
        amount: 50,
      }),
    );
    expect(mismatchErr.code).toBe("VALIDATION");
    expect(closeCalled).toBe(false);

    // Nonexistent trade -> stops at pre-action NOT_FOUND without calling trade/close
    registerNonexistentQueryHandler();
    const notFoundErr = await fail(
      testProvider().refundPayment({ orderId: "ORDER-123", tradeNo: "UNI-MISSING", amount: 50 }),
    );
    expect(notFoundErr.code).toBe("NOT_FOUND");
    expect(closeCalled).toBe(false);

    const directNotFoundErr = await fail(
      testProvider().refundPayment({ tradeNo: "UNI-MISSING", amount: 50 }),
    );
    expect(directNotFoundErr.code).toBe("NOT_FOUND");
    expect(closeCalled).toBe(false);
  });

  it("refundPayment rejects with PROVIDER when orderId query omits TradeNo", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(
          paySuccess(
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Result: [{ MerID: MERCHANT, MerTradeNo: "ORDER-123", TradeStatus: "1" }],
            }),
          ),
        ),
      ),
    );
    const err = await fail(testProvider().refundPayment({ orderId: "ORDER-123", amount: 100 }));
    expect(err.code).toBe("PROVIDER");
  });

  it.each([
    ["capturePayment", "1", { CloseAmt: "0" }, { CloseAmt: "50" }],
    ["cancelCapture", "-1", { CloseAmt: "50" }, { CloseAmt: "0" }],
    ["cancelRefund", "-2", { RemainAmt: "50" }, { RemainAmt: "100" }],
  ] as const)(
    "%s sends CloseType=%s and reconciles pre/post delta",
    async (method, closeType, beforeFields, afterFields) => {
      let queryCalls = 0;
      let captured: ReturnType<typeof parseRequest> | undefined;
      server.use(
        http.post(QUERY_URL, () => {
          queryCalls++;
          return HttpResponse.json(
            paySuccess(
              queryTradePayload({
                TradeNo: "UNI1",
                ...(queryCalls === 1 ? beforeFields : afterFields),
              }),
            ),
          );
        }),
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
      expect(queryCalls).toBe(2);
      expect(captured?.version).toBe("1.0");
      expect(captured?.params).toMatchObject({
        MerID: MERCHANT,
        TradeNo: "UNI1",
        CloseType: closeType,
        TradeAmt: "50",
      });
      expect(result.status).toBe("SUCCESS");
    },
  );

  it("rejects before sending trade/close when pre-action query omits required RemainAmt/CloseAmt baseline", async () => {
    for (const [method, beforeFields] of [
      ["refundPayment", { RefundAmt: "0" }],
      ["capturePayment", { CloseStatus: "9" }],
      ["cancelCapture", { CloseStatus: "1" }],
      ["cancelRefund", { RefundAmt: "50" }],
      ["cancelRefund", { RefundStatus: "1" }],
    ] as const) {
      let closeCalled = false;
      server.use(
        http.post(QUERY_URL, () =>
          HttpResponse.json(paySuccess(queryTradePayload({ TradeNo: "UNI1", ...beforeFields }))),
        ),
        http.post(CLOSE_URL, () => {
          closeCalled = true;
          return HttpResponse.json(
            signedEnvelope(
              "SUCCESS",
              `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
            ),
          );
        }),
      );

      const err = await fail(
        method === "refundPayment"
          ? testProvider().refundPayment({ tradeNo: "UNI1", amount: 50 })
          : testProvider()[method]({ tradeNo: "UNI1", amount: 50 }),
      );
      expect(err.code).toBe("PROVIDER");
      expect(closeCalled).toBe(false);
    }
  });

  it("rejects with UNKNOWN when post-action query omits required RemainAmt/CloseAmt or fails delta check", async () => {
    for (const [method, closeType, beforeFields, afterFields] of [
      ["refundPayment", "2", { RemainAmt: "100" }, { RefundStatus: "2" }],
      ["capturePayment", "1", { CloseStatus: "9", CloseAmt: "0" }, { CloseStatus: "2" }],
      ["cancelCapture", "-1", { CloseStatus: "1", CloseAmt: "50" }, { CloseStatus: "3" }],
      ["cancelRefund", "-2", { RemainAmt: "50" }, { RefundStatus: "3" }],
    ] as const) {
      let calls = 0;
      server.use(
        http.post(QUERY_URL, () => {
          calls++;
          return HttpResponse.json(
            paySuccess(
              queryTradePayload({ TradeNo: "UNI1", ...(calls === 1 ? beforeFields : afterFields) }),
            ),
          );
        }),
        http.post(CLOSE_URL, () =>
          HttpResponse.json(
            signedEnvelope(
              "SUCCESS",
              `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=${closeType}`,
            ),
          ),
        ),
      );

      const err = await fail(
        method === "refundPayment"
          ? testProvider().refundPayment({ tradeNo: "UNI1", amount: 50 })
          : testProvider()[method]({ tradeNo: "UNI1", amount: 50 }),
      );
      expect(err.code).toBe("UNKNOWN");
    }
  });

  it("always reconciles via post-query even when close response echoes Timestamp and TradeAmt", async () => {
    let queryCalls = 0;
    server.use(
      http.post(QUERY_URL, () => {
        queryCalls++;
        return HttpResponse.json(
          paySuccess(queryTradePayload({ TradeNo: "UNI1", RemainAmt: "100" })),
        );
      }),
      http.post(CLOSE_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
    );

    const err = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(err.code).toBe("UNKNOWN");
    expect(queryCalls).toBe(2);
  });

  it("rejects SUCCESS when post-action query fails (UNKNOWN)", async () => {
    let calls = 0;
    server.use(
      http.post(QUERY_URL, () => {
        calls++;
        if (calls === 1) {
          return HttpResponse.json(
            paySuccess(queryTradePayload({ TradeNo: "UNI1", RemainAmt: "100" })),
          );
        }
        return HttpResponse.error();
      }),
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=處理成功&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );
  });

  it("maps post-mutation signed errors ONLY when identity, TradeAmt, and exact Timestamp are bound; otherwise rejects with UNKNOWN", async () => {
    registerExistingTradeHandler();

    // Bound CLOSE03001 -> NOT_FOUND
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "CLOSE03001",
            `Status=CLOSE03001&Message=處理失敗，查無符合訂單&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
    );
    const nf = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(nf.code).toBe("NOT_FOUND");
    expect(nf.rawCode).toBe("CLOSE03001");

    // Bound CLOSE02015 -> VALIDATION
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "CLOSE02015",
            `Status=CLOSE02015&Message=執行類別，數值錯誤&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
    );
    const valErr = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(valErr.code).toBe("VALIDATION");
    expect(valErr.rawCode).toBe("CLOSE02015");

    // Bound DEF01007 -> AUTH
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "DEF01007",
            `Status=DEF01007&Message=Hash比對不符合&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
    );
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "AUTH",
    );

    // Bound CLOSE03009 -> PROVIDER
    server.use(
      http.post(CLOSE_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "CLOSE03009",
            `Status=CLOSE03009&Message=rejected&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
    );
    const provErr = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(isPaymentError(provErr)).toBe(true);
    expect(provErr.code).toBe("PROVIDER");

    // Any error omitting Timestamp/TradeAmt/TradeNo/CloseType/MerID or conflicting -> UNKNOWN
    for (const unboundOrConflicting of [
      `Status=CLOSE02015&Message=no-ts&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=100`,
      `Status=CLOSE02015&Message=no-amt&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
      `Status=DEF01007&Message=no-identity&MerID=${MERCHANT}`,
      `Status=CLOSE03001&Message=no-ts&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
      `Status=CLOSE02015&Message=wrong-mer&MerID=OTHERMER&TradeNo=UNI1&CloseType=2`,
      `Status=CLOSE02015&Message=wrong-trade&MerID=${MERCHANT}&TradeNo=OTHER&CloseType=2`,
      `Status=CLOSE02015&Message=wrong-action&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=1`,
      `Status=CLOSE02015&Message=wrong-amt&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=999`,
      `Status=CLOSE02015&Message=wrong-ts&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&Timestamp=1`,
    ]) {
      server.use(
        http.post(CLOSE_URL, () =>
          HttpResponse.json(signedEnvelope("CLOSE02015", unboundOrConflicting)),
        ),
      );
      expect(
        (await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code,
      ).toBe("UNKNOWN");
    }
  });

  it("rejects missing TradeNo/CloseType in SUCCESS payloads (prevents notify/payment replay)", async () => {
    registerExistingTradeHandler();
    for (const payload of [
      `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1`,
      `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&CloseType=2`,
    ]) {
      server.use(http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", payload))));
      expect(
        (await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code,
      ).toBe("UNKNOWN");
    }
  });

  it("does not trust unsigned envelopes (outer SUCCESS or unsigned outer errors -> UNKNOWN)", async () => {
    registerExistingTradeHandler();
    for (const body of [
      { Status: "SUCCESS" },
      payError("CLOSE02010", "未有請退款金額"),
      payError("DEF01005", "查無商店"),
      payError("ERR02", "bad"),
    ]) {
      server.use(http.post(CLOSE_URL, () => HttpResponse.json(body)));
      expect(
        (await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code,
      ).toBe("UNKNOWN");
    }
  });

  it("treats bad HashInfo, decrypt error, missing Status, non-JSON, HTTP errors, and transport/stream failures as UNKNOWN", async () => {
    registerExistingTradeHandler();

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json({ ...signedEnvelope("SUCCESS", CLOSE_OK), HashInfo: "0".repeat(64) }),
      ),
    );
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: "zz",
          HashInfo: payuniHashInfo("zz", KEY, IV),
        }),
      ),
    );
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    server.use(
      http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", "Message=x"))),
    );
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    server.use(http.post(CLOSE_URL, () => new HttpResponse("<html>", { status: 200 })));
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    server.use(http.post(CLOSE_URL, () => HttpResponse.json(["bad"])));
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    server.use(http.post(CLOSE_URL, () => new HttpResponse("oops", { status: 502 })));
    const http502 = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(http502.code).toBe("UNKNOWN");
    expect(http502.rawCode).toBe("502");

    server.use(http.post(CLOSE_URL, () => HttpResponse.error()));
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    const brokenStream = new ReadableStream({
      start(controller) {
        controller.error(new Error("socket reset during body read"));
      },
    });
    server.use(http.post(CLOSE_URL, () => new HttpResponse(brokenStream, { status: 200 })));
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );
  });

  it("propagates pre-mutation getPayment AUTH/NETWORK errors instead of sending trade/close", async () => {
    let closeSent = false;
    server.use(
      http.post(QUERY_URL, () => HttpResponse.error()),
      http.post(CLOSE_URL, () => {
        closeSent = true;
        return HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK));
      }),
    );

    const err = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(err.code).toBe("NETWORK");
    expect(closeSent).toBe(false);
  });

  it("logs raw and decrypted payloads when PAID_DEBUG=1", async () => {
    let calls = 0;
    server.use(
      http.post(QUERY_URL, () => {
        calls++;
        return HttpResponse.json(
          paySuccess(queryTradePayload(calls === 1 ? { RemainAmt: "100" } : { RemainAmt: "0" })),
        );
      }),
      http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", CLOSE_OK))),
    );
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

  it("rejects invalid inputs and invalid credential byte length before sending", async () => {
    expect((await fail(testProvider().refundPayment({ orderId: "", amount: 100 }))).code).toBe(
      "VALIDATION",
    );
    for (const bad of [
      { tradeNo: "UNI1", amount: 0 },
      { tradeNo: "UNI1", amount: 10.5 },
    ]) {
      expect((await fail(testProvider().refundPayment(bad))).code).toBe("VALIDATION");
    }
    for (const badClose of [
      { tradeNo: "", amount: 100 },
      { tradeNo: "UNI1", amount: 0 },
    ]) {
      expect((await fail(testProvider().capturePayment(badClose))).code).toBe("VALIDATION");
    }
    expect(
      (
        await fail(
          testProvider({ hashKey: "short" }).capturePayment({ tradeNo: "UNI1", amount: 100 }),
        )
      ).code,
    ).toBe("AUTH");
  });
});

describe("PAYUNi cancelAuthorization — trade/cancel", () => {
  it("sends Version 1.0 with TradeNo only and reconciles recognized pre -> canceled state", async () => {
    let queryCalls = 0;
    let captured: ReturnType<typeof parseRequest> | undefined;
    server.use(
      http.post(QUERY_URL, () => {
        queryCalls++;
        return HttpResponse.json(
          paySuccess(
            queryTradePayload({
              TradeNo: "UNI1",
              TradeStatus: queryCalls === 1 ? "1" : "3",
              CloseStatus: "9",
            }),
          ),
        );
      }),
      http.post(CANCEL_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope("SUCCESS", `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1`),
        );
      }),
    );

    const result = await testProvider().cancelAuthorization({ tradeNo: "UNI1" });

    expect(queryCalls).toBe(2);
    expect(captured?.version).toBe("1.0");
    expect(Object.keys(captured?.params ?? {}).sort()).toEqual(["MerID", "Timestamp", "TradeNo"]);
    expect(result.status).toBe("SUCCESS");
  });

  it("rejects cancelAuthorization before sending trade/cancel on unrecognized or non-cancelable state, and rejects post-action mismatch/CloseType with UNKNOWN", async () => {
    for (const [preTradeStatus, expectedCode] of [
      ["", "PROVIDER"],
      ["2", "CONFLICT"],
      ["3", "CONFLICT"],
      ["4", "CONFLICT"],
    ] as const) {
      let cancelCalled = false;
      server.use(
        http.post(QUERY_URL, () =>
          HttpResponse.json(
            paySuccess(
              JSON.stringify({
                Status: "SUCCESS",
                MerID: MERCHANT,
                Result: [
                  {
                    MerID: MERCHANT,
                    TradeNo: "UNI1",
                    TradeStatus: preTradeStatus,
                  },
                ],
              }),
            ),
          ),
        ),
        http.post(CANCEL_URL, () => {
          cancelCalled = true;
          return HttpResponse.json(
            signedEnvelope("SUCCESS", `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1`),
          );
        }),
      );
      const err = await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }));
      expect(err.code).toBe(expectedCode);
      expect(cancelCalled).toBe(false);
    }

    // Pre-action status is cancelable ("1"), but post-action status does not transition to canceled ("3") -> UNKNOWN
    registerExistingTradeHandler({ TradeStatus: "1" });
    server.use(
      http.post(CANCEL_URL, () =>
        HttpResponse.json(
          signedEnvelope("SUCCESS", `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1`),
        ),
      ),
    );
    expect((await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }))).code).toBe(
      "UNKNOWN",
    );

    server.use(
      http.post(CANCEL_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            `Status=SUCCESS&Message=ok&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    expect((await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }))).code).toBe(
      "UNKNOWN",
    );

    server.use(
      http.post(CANCEL_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CANCEL02010",
            `Status=CANCEL02010&Message=err&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    expect((await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }))).code).toBe(
      "UNKNOWN",
    );
  });

  it("short-circuits pre-action NOT_FOUND without calling trade/cancel, and maps bound CANCEL03001 to NOT_FOUND", async () => {
    let cancelCalled = false;
    registerNonexistentQueryHandler();
    server.use(
      http.post(CANCEL_URL, () => {
        cancelCalled = true;
        return HttpResponse.json(signedEnvelope("CANCEL03001", "Status=CANCEL03001"));
      }),
    );
    const preErr = await fail(testProvider().cancelAuthorization({ tradeNo: "UNI1" }));
    expect(preErr.code).toBe("NOT_FOUND");
    expect(preErr.rawCode).toBe("QUERY03001");
    expect(cancelCalled).toBe(false);

    registerExistingTradeHandler({ TradeStatus: "1" });
    server.use(
      http.post(CANCEL_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "CANCEL03001",
            `Status=CANCEL03001&Message=取消授權失敗，查無符合訂單&MerID=${MERCHANT}&TradeNo=UNI1&Timestamp=${params.Timestamp}`,
          ),
        );
      }),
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

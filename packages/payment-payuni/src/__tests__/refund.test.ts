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
  it("refundPayment resolves tradeNo from orderId and reconciles pre/post balances", async () => {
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

    expect(queryCalls).toBe(2);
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
            queryTradePayload(
              queryCalls === 1
                ? { RemainAmt: "100", RefundAmt: "0" }
                : { RemainAmt: "0", RefundAmt: "100" },
            ),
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

  it("refundPayment cross-checks orderId against tradeNo when both are supplied and snapshots amount before await", async () => {
    let queryCalls = 0;
    let sentAmt: string | undefined;
    const req = { orderId: "ORDER-123", tradeNo: "UNI20260630000001", amount: 50 };

    server.use(
      http.post(QUERY_URL, () => {
        queryCalls++;
        if (queryCalls === 1) {
          req.amount = 999; // mutate in flight during lookup
          return HttpResponse.json(
            paySuccess(queryTradePayload({ RemainAmt: "100", RefundAmt: "0" })),
          );
        }
        return HttpResponse.json(
          paySuccess(queryTradePayload({ RemainAmt: "50", RefundAmt: "50" })),
        );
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
        HttpResponse.json(paySuccess(queryTradePayload({ RemainAmt: "100", RefundAmt: "0" }))),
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

    // Nonexistent tradeNo when both orderId + tradeNo supplied -> NOT_FOUND without calling trade/close
    registerNonexistentQueryHandler();
    const notFoundErr = await fail(
      testProvider().refundPayment({ orderId: "ORDER-123", tradeNo: "UNI-MISSING", amount: 50 }),
    );
    expect(notFoundErr.code).toBe("NOT_FOUND");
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
    [
      "capturePayment",
      "1",
      { CloseStatus: "9", CloseAmt: "0" },
      { CloseStatus: "1", CloseAmt: "50" },
    ],
    [
      "cancelCapture",
      "-1",
      { CloseStatus: "1", CloseAmt: "50" },
      { CloseStatus: "3", CloseAmt: "0" },
    ],
    [
      "cancelRefund",
      "-2",
      { RefundStatus: "1", RemainAmt: "50", RefundAmt: "50" },
      { RefundStatus: "3", RemainAmt: "100", RefundAmt: "0" },
    ],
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

  it("reconciles via RefundAmt pair when RemainAmt is absent on refund and cancelRefund", async () => {
    for (const [method, closeType, beforeFields, afterFields] of [
      ["refundPayment", "2", { RefundAmt: "0" }, { RefundAmt: "50" }],
      ["cancelRefund", "-2", { RefundAmt: "50" }, { RefundAmt: "0" }],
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

      const res =
        method === "refundPayment"
          ? await testProvider().refundPayment({ tradeNo: "UNI1", amount: 50 })
          : await testProvider()[method]({ tradeNo: "UNI1", amount: 50 });
      expect(res.status).toBe("SUCCESS");
    }
  });

  it("requires complete before/after amount pairs (never defaults missing amounts or accepts status-only changes)", async () => {
    for (const [method, closeType, beforeFields, afterFields] of [
      ["refundPayment", "2", { RefundStatus: "9" }, { RefundStatus: "2", RefundAmt: "50" }],
      ["capturePayment", "1", { CloseStatus: "9" }, { CloseStatus: "2", CloseAmt: "50" }],
      ["capturePayment", "1", { CloseStatus: "9" }, { CloseStatus: "2" }],
      ["cancelCapture", "-1", { CloseStatus: "1", CloseAmt: "50" }, { CloseStatus: "3" }],
      ["cancelRefund", "-2", { RefundStatus: "1", RefundAmt: "50" }, { RefundStatus: "3" }],
      ["cancelRefund", "-2", { RefundStatus: "1" }, { RefundStatus: "3" }],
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
          paySuccess(queryTradePayload({ TradeNo: "UNI1", RemainAmt: "100", RefundAmt: "0" })),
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

  it("rejects SUCCESS when post-action query fails or trade has no pre-action snapshot (UNKNOWN)", async () => {
    let calls = 0;
    server.use(
      http.post(QUERY_URL, () => {
        calls++;
        if (calls === 1) {
          return HttpResponse.json(
            paySuccess(queryTradePayload({ TradeNo: "UNI1", RemainAmt: "100", RefundAmt: "0" })),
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

    registerNonexistentQueryHandler();
    server.use(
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

  it("maps signed CLOSE03001 to NOT_FOUND only when MerID, TradeNo, and CloseType all match", async () => {
    registerNonexistentQueryHandler();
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
    const err = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.rawCode).toBe("CLOSE03001");
    expect(err.rawMessage).toBe("處理失敗，查無符合訂單");
  });

  it("rejects unsigned or incomplete/mismatched CLOSE03001 with UNKNOWN rather than NOT_FOUND", async () => {
    registerNonexistentQueryHandler();
    server.use(http.post(CLOSE_URL, () => HttpResponse.json(payError("CLOSE03001", "not found"))));
    expect((await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code).toBe(
      "UNKNOWN",
    );

    for (const payload of [
      `Status=CLOSE03001&Message=查無&MerID=${MERCHANT}&TradeNo=OTHER&CloseType=2`,
      `Status=CLOSE03001&Message=查無&MerID=${MERCHANT}&CloseType=2`,
      `Status=CLOSE03001&Message=查無&MerID=${MERCHANT}&TradeNo=UNI1`,
    ]) {
      server.use(
        http.post(CLOSE_URL, () => HttpResponse.json(signedEnvelope("CLOSE03001", payload))),
      );
      expect(
        (await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code,
      ).toBe("UNKNOWN");
    }
  });

  it("rejects missing TradeNo/CloseType in SUCCESS payloads (prevents notify/payment replay)", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(
          paySuccess(queryTradePayload({ TradeNo: "UNI1", RemainAmt: "100", RefundAmt: "0" })),
        ),
      ),
    );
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

  it("requires exact signed trade identity before mapping non-AUTH errors and rejects conflicts as UNKNOWN", async () => {
    registerNonexistentQueryHandler();
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CLOSE02015",
            `Status=CLOSE02015&Message=執行類別，數值錯誤&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    const valErr = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(valErr.code).toBe("VALIDATION");
    expect(valErr.rawCode).toBe("CLOSE02015");

    // Incomplete or conflicting signed errors must reject as UNKNOWN
    for (const badErrorPayload of [
      `Status=CLOSE02015&Message=merchant-only&MerID=${MERCHANT}`,
      `Status=CLOSE02015&Message=err&MerID=OTHERMER&TradeNo=UNI1&CloseType=2`,
      `Status=CLOSE02015&Message=err&MerID=${MERCHANT}&TradeNo=OTHER&CloseType=2`,
      `Status=CLOSE02015&Message=err&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=1`,
      `Status=CLOSE02015&Message=err&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&TradeAmt=999`,
      `Status=CLOSE02015&Message=err&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2&Timestamp=1`,
      `Status=CLOSE02015&Message=no-merid`,
    ]) {
      server.use(
        http.post(CLOSE_URL, () =>
          HttpResponse.json(signedEnvelope("CLOSE02015", badErrorPayload)),
        ),
      );
      expect(
        (await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }))).code,
      ).toBe("UNKNOWN");
    }

    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope("DEF01007", `Status=DEF01007&Message=Hash比對不符合&MerID=${MERCHANT}`),
        ),
      ),
    );
    const authErr = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(authErr.code).toBe("AUTH");
  });

  it("maps other decrypted error Status to PROVIDER when exact identity holds", async () => {
    registerNonexistentQueryHandler();
    server.use(
      http.post(CLOSE_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "CLOSE03009",
            `Status=CLOSE03009&Message=rejected&MerID=${MERCHANT}&TradeNo=UNI1&CloseType=2`,
          ),
        ),
      ),
    );
    const err = await fail(testProvider().refundPayment({ tradeNo: "UNI1", amount: 100 }));
    expect(isPaymentError(err)).toBe(true);
    expect(err.code).toBe("PROVIDER");
    expect(err.rawCode).toBe("CLOSE03009");
  });

  it("does not trust unsigned envelopes (outer SUCCESS or unsigned outer errors -> UNKNOWN)", async () => {
    registerNonexistentQueryHandler();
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
    registerNonexistentQueryHandler();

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
          paySuccess(
            queryTradePayload(
              calls === 1
                ? { RemainAmt: "100", RefundAmt: "0" }
                : { RemainAmt: "0", RefundAmt: "100" },
            ),
          ),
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
  it("sends Version 1.0 with TradeNo only and reconciles pre -> canceled state", async () => {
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

  it("rejects cancelAuthorization if reply carries CloseType or does not transition to canceled (UNKNOWN)", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(paySuccess(queryTradePayload({ TradeNo: "UNI1", TradeStatus: "1" }))),
      ),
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

  it("maps signed CANCEL03001 to NOT_FOUND", async () => {
    registerNonexistentQueryHandler();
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

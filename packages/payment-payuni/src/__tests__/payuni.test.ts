import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPayuniProvider } from "../provider.js";
import { isPaymentError, PaymentError, supports } from "@paid-tw/payment";
import {
  KEY,
  IV,
  MERCHANT,
  parseRequest,
  paySuccess,
  payError,
  payuniEncrypt,
  payuniHashInfo,
  QUERY_URL,
  server,
  signedEnvelope,
  testProvider,
} from "./server.js";
import {
  QUERY_FLAT_LINEPAY,
  QUERY_JSON_PAID,
  QUERY_NOT_FOUND_MER_TRADE_NO,
  QUERY_NOT_FOUND_TRADE_NO,
  QUERY_QS_JSON_RESULT,
  queryNotFoundPayload,
  queryWalletPaid,
} from "./fixtures.js";

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("PAYUNi getPayment — success shapes", () => {
  it("normalizes a JSON `Result` array (paid card)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_JSON_PAID))));

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-123" });

    expect(data.status).toBe("paid");
    expect(data.method).toBe("card");
    expect(data.amount).toBe(100);
    expect(data.tradeNo).toBe("UNI20260630000001");
    expect(data.merTradeNo).toBe("ORDER-123");
    // raw keeps the fields the pretty formatter renders (card/bank/fee).
    expect((data.raw as Record<string, unknown>).Card6No).toBe("400022");
    expect((data.raw as Record<string, unknown>).CardBank).toBe("807");
  });

  it("treats a blank TradeAmt as unknown (undefined), not 0", async () => {
    const payload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      Result: [{ TradeNo: "UNI9", MerTradeNo: "ORDER-9", TradeStatus: "9", TradeAmt: "" }],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-9" });
    expect(data.status).toBe("unpaid");
    expect(data.amount).toBeUndefined();
  });

  it("normalizes flattened `Result[0][Field]` querystring keys (LINE Pay)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_FLAT_LINEPAY))));

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-456" });

    expect(data.status).toBe("paid");
    expect(data.method).toBe("linepay");
    expect(data.amount).toBe(250);
    expect(data.tradeNo).toBe("UNI20260630000002");
  });

  it("normalizes a querystring whose `Result` is a JSON string (pending ATM)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_QS_JSON_RESULT))));

    const data = await testProvider().getPayment({ tradeNo: "UNI20260630000003" });

    expect(data.status).toBe("pending");
    expect(data.method).toBe("atm");
    expect(data.amount).toBe(80);
  });

  it("normalizes a single-object `Result`, lowercase HashInfo, and no inner Status when outer is SUCCESS", async () => {
    const payload = JSON.stringify({
      MerID: MERCHANT,
      Result: {
        TradeNo: "UNI10",
        MerTradeNo: "ORDER-10",
        TradeStatus: "0",
        PaymentType: "3",
        TradeAmt: "NaN",
      },
    });
    const envelope = paySuccess(payload);
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({
          ...envelope,
          HashInfo: envelope.HashInfo.toLowerCase(),
        }),
      ),
    );

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-10" });

    expect(data.status).toBe("initialized");
    expect(data.method).toBe("cvs");
    expect(data.amount).toBeUndefined();
    expect(data.tradeNo).toBe("UNI10");
  });

  it("normalizes flat payload without Result wrapper and ignores Result[1] entries", async () => {
    const payload = [
      "Status=SUCCESS",
      `MerID=${MERCHANT}`,
      "Result[0][TradeNo]=UNI11",
      "Result[0][MerTradeNo]=ORDER-11",
      "Result[0][TradeStatus]=2",
      "Result[0][PaymentType]=11",
      "Result[1][TradeNo]=UNI-IGNORED",
    ].join("&");
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-11" });

    expect(data.status).toBe("failed");
    expect(data.method).toBe("jkopay");
    expect(data.tradeNo).toBe("UNI11");
  });

  it.each([
    ["3", "canceled"],
    ["4", "expired"],
    ["99", "99"],
    [undefined, "unknown"],
  ])("maps TradeStatus %s to %s", async (tradeStatus, expected) => {
    const payload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      Result: [
        {
          TradeNo: "UNI-S",
          MerTradeNo: "ORDER-S",
          ...(tradeStatus === undefined ? {} : { TradeStatus: tradeStatus }),
          PaymentType: "99",
        },
      ],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-S" });

    expect(data.status).toBe(expected);
    expect(data.method).toBe("99");
  });

  it("trims whitespace-padded credentials consistently for signing, hashing, and decryption", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_JSON_PAID))));

    const data = await testProvider({
      merchantId: ` ${MERCHANT} `,
      hashKey: ` ${KEY} `,
      hashIv: ` ${IV}\n`,
    }).getPayment({ merTradeNo: "ORDER-123" });

    expect(data.status).toBe("paid");
    expect(data.merTradeNo).toBe("ORDER-123");
  });

  it("trusts decrypted SUCCESS even when outer Status is an error", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY03001", QUERY_JSON_PAID, "err")),
      ),
    );

    const data = await testProvider().getPayment({ merTradeNo: "ORDER-123" });

    expect(data.status).toBe("paid");
    expect(data.merTradeNo).toBe("ORDER-123");
  });

  it("falls back to querystring when Result is invalid JSON or payload starts with malformed brace", async () => {
    const qsBadResult = `Status=SUCCESS&MerID=${MERCHANT}&Result=not-json&TradeNo=UNI12&TradeStatus=1`;
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(qsBadResult))));
    const d1 = await testProvider().getPayment({ tradeNo: "UNI12" });
    expect(d1.status).toBe("paid");
    expect(d1.method).toBe("unknown");
    expect(d1.tradeNo).toBe("UNI12");

    const malformedJsonBrace = `{bad=1&Status=SUCCESS&MerID=${MERCHANT}&TradeNo=UNI13&TradeStatus=1&PaymentType=1`;
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(malformedJsonBrace))));
    const d2 = await testProvider().getPayment({ tradeNo: "UNI13" });
    expect(d2.status).toBe("paid");
    expect(d2.method).toBe("card");
    expect(d2.tradeNo).toBe("UNI13");
  });

  it("accepts signed Result[0].MerID when top-level MerID is omitted", async () => {
    const payload = JSON.stringify({
      Status: "SUCCESS",
      Result: [{ MerID: MERCHANT, TradeNo: "UNI14", MerTradeNo: "ORDER-14", TradeStatus: "1" }],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-14" });
    expect(data.status).toBe("paid");
    expect(data.tradeNo).toBe("UNI14");
  });

  it("strips trailing slashes on baseUrl and selects sandbox/production origins", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_JSON_PAID))));
    const dTrailing = await testProvider({
      baseUrl: `${QUERY_URL.replace("/api/trade/query", "")}///`,
    }).getPayment({
      merTradeNo: "ORDER-123",
    });
    expect(dTrailing.status).toBe("paid");

    server.use(
      http.post("https://sandbox-api.payuni.com.tw/api/trade/query", () =>
        HttpResponse.json(paySuccess(QUERY_JSON_PAID)),
      ),
      http.post("https://api.payuni.com.tw/api/trade/query", () =>
        HttpResponse.json(paySuccess(QUERY_JSON_PAID)),
      ),
    );
    const dSandbox = await createPayuniProvider({
      merchantId: MERCHANT,
      hashKey: KEY,
      hashIv: IV,
      sandbox: true,
    }).getPayment({ merTradeNo: "ORDER-123" });
    expect(dSandbox.status).toBe("paid");

    const dProd = await createPayuniProvider({
      merchantId: MERCHANT,
      hashKey: KEY,
      hashIv: IV,
    }).getPayment({ merTradeNo: "ORDER-123" });
    expect(dProd.status).toBe("paid");
  });

  it("logs status, raw response, and decrypted payload when PAID_DEBUG=1", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_JSON_PAID))));
    vi.stubEnv("PAID_DEBUG", "1");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const data = await testProvider().getPayment({ merTradeNo: "ORDER-123" });
      expect(data.status).toBe("paid");
      expect(errSpy).toHaveBeenCalledWith("[payuni] status:", 200);
      expect(errSpy).toHaveBeenCalledWith("[payuni] response:", expect.any(String));
      expect(errSpy).toHaveBeenCalledWith("[payuni] decrypted:", QUERY_JSON_PAID);
    } finally {
      errSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
  it("correlates responses against captured request parameters even if caller mutates input in flight", async () => {
    const mutableReq = { merTradeNo: "ORDER-123" };
    server.use(
      http.post(QUERY_URL, () => {
        mutableReq.merTradeNo = "MUTATED-AFTER-SEND";
        return HttpResponse.json(paySuccess(QUERY_JSON_PAID));
      }),
    );
    const data = await testProvider().getPayment(mutableReq);
    expect(data.status).toBe("paid");
    expect(data.merTradeNo).toBe("ORDER-123");

    const mutableNotFoundReq = { merTradeNo: "NOPE" };
    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        const { merId, params } = parseRequest(await request.text());
        mutableNotFoundReq.merTradeNo = "MUTATED-AFTER-SEND";
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03001",
            queryNotFoundPayload({
              merId: merId ?? "",
              merTradeNo: params.MerTradeNo ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
        );
      }),
    );
    const err = await testProvider()
      .getPayment(mutableNotFoundReq)
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("NOT_FOUND");
  });
});

describe("PAYUNi getPayment — wallets (PaymentType 1 + AuthType)", () => {
  it.each([
    ["4", "applepay"],
    ["5", "googlepay"],
    ["6", "samsungpay"],
    ["8", "clicktopay"],
  ])("AuthType %s is reported as %s, not card", async (authType, method) => {
    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(paySuccess(queryWalletPaid(authType)))),
    );
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-321" });
    expect(data.status).toBe("paid");
    expect(data.method).toBe(method);
    expect((data.raw as Record<string, unknown>).AuthType).toBe(authType);
  });

  it.each([
    ["0"],
    [""],
    ["1"],
    ["2"],
    ["3"],
    ["7"],
    ["99"],
    ["constructor"],
    ["__proto__"],
    ["toString"],
    [undefined],
  ])("AuthType %s stays card", async (authType) => {
    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(paySuccess(queryWalletPaid(authType)))),
    );
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-321" });
    expect(data.method).toBe("card");
  });

  it.each([
    [4, "applepay"],
    [5, "googlepay"],
    [6, "samsungpay"],
    [8, "clicktopay"],
  ])("coerces numeric JSON PaymentType 1 + AuthType %s to %s", async (authType, method) => {
    const payload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      Result: [
        {
          TradeNo: "UNI-NUM",
          MerTradeNo: "ORDER-NUM",
          TradeStatus: 1,
          PaymentType: 1,
          AuthType: authType,
        },
      ],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-NUM" });
    expect(data.method).toBe(method);
  });

  it("extracts wallet method from flattened Result[0][AuthType] querystring shape", async () => {
    const payload = [
      "Status=SUCCESS",
      `MerID=${MERCHANT}`,
      "Result[0][TradeNo]=UNI-FLAT",
      "Result[0][MerTradeNo]=ORDER-FLAT",
      "Result[0][TradeStatus]=1",
      "Result[0][PaymentType]=1",
      "Result[0][AuthType]=5",
    ].join("&");
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-FLAT" });
    expect(data.method).toBe("googlepay");
  });

  it("extracts wallet method from querystring JSON Result shape", async () => {
    const payload = [
      "Status=SUCCESS",
      `MerID=${MERCHANT}`,
      `Result=${encodeURIComponent(
        JSON.stringify([
          {
            TradeNo: "UNI-QS",
            MerTradeNo: "ORDER-QS",
            TradeStatus: "1",
            PaymentType: "1",
            AuthType: "8",
          },
        ]),
      )}`,
    ].join("&");
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-QS" });
    expect(data.method).toBe("clicktopay");
  });

  it.each([
    ["2", "atm"],
    ["3", "cvs"],
    ["9", "linepay"],
    ["11", "jkopay"],
    ["99", "99"],
    [undefined, "unknown"],
  ])("ignores AuthType when PaymentType is %s", async (paymentType, expectedMethod) => {
    const payload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      Result: [
        {
          TradeNo: "UNI8",
          MerTradeNo: "ORDER-8",
          TradeStatus: "1",
          ...(paymentType === undefined ? {} : { PaymentType: paymentType }),
          AuthType: "4",
        },
      ],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(payload))));
    const data = await testProvider().getPayment({ merTradeNo: "ORDER-8" });
    expect(data.method).toBe(expectedMethod);
  });
});

describe("PAYUNi getPayment — request signing", () => {
  it("sends Version 2.0 + an encrypted, hashed body carrying MerTradeNo or TradeNo", async () => {
    let captured: ReturnType<typeof parseRequest> | undefined;
    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(paySuccess(QUERY_JSON_PAID));
      }),
    );

    await testProvider().getPayment({ merTradeNo: "ORDER-123" });

    expect(captured?.merId).toBe("TESTMER01");
    expect(captured?.version).toBe("2.0");
    expect(captured?.hashInfo).toMatch(/^[0-9A-F]{64}$/); // SHA-256 hex, upper
    expect(captured?.params.MerTradeNo).toBe("ORDER-123");
    expect(captured?.params.TradeNo).toBeUndefined();
    expect(captured?.params.Timestamp).toMatch(/^\d+$/);

    await testProvider().getPayment({ tradeNo: "UNI20260630000001" });
    expect(captured?.params.TradeNo).toBe("UNI20260630000001");
    expect(captured?.params.MerTradeNo).toBeUndefined();
  });
});

describe("PAYUNi getPayment — error mapping", () => {
  it("maps verbatim sandbox QUERY03001 fixtures (MerTradeNo and TradeNo) to NOT_FOUND", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1797359630 * 1000);

      const merEnvelope = signedEnvelope("QUERY03001", QUERY_NOT_FOUND_MER_TRADE_NO);
      server.use(http.post(QUERY_URL, () => HttpResponse.json(merEnvelope)));
      const errMer = await testProvider()
        .getPayment({ merTradeNo: "paidnope1797359630" })
        .catch((e) => e);
      expect(isPaymentError(errMer)).toBe(true);
      expect((errMer as PaymentError).code).toBe("NOT_FOUND");
      expect((errMer as PaymentError).rawCode).toBe("QUERY03001");
      expect((errMer as PaymentError).rawMessage).toBe("查無符合訂單資料");
      expect((errMer as PaymentError).raw).toEqual(merEnvelope);

      const tradeEnvelope = signedEnvelope("QUERY03001", QUERY_NOT_FOUND_TRADE_NO);
      server.use(http.post(QUERY_URL, () => HttpResponse.json(tradeEnvelope)));
      const errTrade = await testProvider()
        .getPayment({ tradeNo: "1700000000000000001" })
        .catch((e) => e);
      expect((errTrade as PaymentError).code).toBe("NOT_FOUND");
      expect((errTrade as PaymentError).rawCode).toBe("QUERY03001");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects same-second signed QUERY03001 replay across provider instances", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1800000000 * 1000);
      let firstEnvelope: ReturnType<typeof signedEnvelope> | undefined;
      const seenTimestamps: string[] = [];

      server.use(
        http.post(QUERY_URL, async ({ request }) => {
          const { merId, params } = parseRequest(await request.text());
          seenTimestamps.push(params.Timestamp ?? "");
          if (seenTimestamps.length === 1) {
            firstEnvelope = signedEnvelope(
              "QUERY03001",
              queryNotFoundPayload({
                merId: merId ?? "",
                merTradeNo: params.MerTradeNo ?? "",
                timestamp: params.Timestamp ?? "",
              }),
            );
          }
          // Replay the first query's signed QUERY03001 to the second query in the same second.
          return HttpResponse.json(firstEnvelope);
        }),
      );

      const err1 = await testProvider()
        .getPayment({ merTradeNo: "ORDER-SAME-SEC" })
        .catch((e) => e);
      expect((err1 as PaymentError).code).toBe("NOT_FOUND");

      const err2 = await testProvider()
        .getPayment({ merTradeNo: "ORDER-SAME-SEC" })
        .catch((e) => e);
      expect((err2 as PaymentError).code).toBe("PROVIDER");
      expect((err2 as PaymentError).rawCode).toBe("QUERY03001");
      expect(seenTimestamps).toEqual(["1800000000", "1800000001"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects tradeNo-only QUERY03001 when TradeNo is missing or unexpected MerTradeNo is present", async () => {
    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        const { merId, params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03001",
            new URLSearchParams({
              Status: "QUERY03001",
              Message: "查無符合訂單資料",
              MerID: merId ?? "",
              MerTradeNo: "UNEXPECTED-ORDER",
              TradeNo: params.TradeNo ?? "",
              Timestamp: params.Timestamp ?? "",
            }).toString(),
          ),
        );
      }),
    );
    const errExtraMer = await testProvider()
      .getPayment({ tradeNo: "1700000000000000001" })
      .catch((e) => e);
    expect((errExtraMer as PaymentError).code).toBe("PROVIDER");

    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        const { merId, params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03001",
            new URLSearchParams({
              Status: "QUERY03001",
              Message: "查無符合訂單資料",
              MerID: merId ?? "",
              Timestamp: params.Timestamp ?? "",
            }).toString(),
          ),
        );
      }),
    );
    const errMissingTrade = await testProvider()
      .getPayment({ tradeNo: "1700000000000000001" })
      .catch((e) => e);
    expect((errMissingTrade as PaymentError).code).toBe("PROVIDER");
  });

  it.each([
    [
      "mismatched MerTradeNo",
      (merId: string, ts: string) => ({ MerID: merId, MerTradeNo: "OTHER-ORDER", Timestamp: ts }),
    ],
    [
      "mismatched TradeNo",
      (merId: string, ts: string) => ({
        MerID: merId,
        MerTradeNo: "NOPE",
        TradeNo: "OTHER-TRADE",
        Timestamp: ts,
      }),
    ],
    [
      "mismatched MerID",
      (_merId: string, ts: string) => ({ MerID: "OTHERMER", MerTradeNo: "NOPE", Timestamp: ts }),
    ],
    ["missing Timestamp", (merId: string) => ({ MerID: merId, MerTradeNo: "NOPE" })],
    [
      "non-numeric Timestamp",
      (merId: string) => ({ MerID: merId, MerTradeNo: "NOPE", Timestamp: "bad-ts" }),
    ],
    [
      "recent Timestamp replay (30s earlier)",
      (merId: string, ts: string) => ({
        MerID: merId,
        MerTradeNo: "NOPE",
        Timestamp: String(Number(ts) - 30),
      }),
    ],
    ["missing order identifier", (merId: string, ts: string) => ({ MerID: merId, Timestamp: ts })],
  ])(
    "rejects replayed/uncorrelated signed QUERY03001 (%s) as PROVIDER",
    async (_label, buildFields) => {
      let envelope: ReturnType<typeof signedEnvelope> | undefined;
      server.use(
        http.post(QUERY_URL, async ({ request }) => {
          const { merId, params } = parseRequest(await request.text());
          envelope = signedEnvelope(
            "QUERY03001",
            new URLSearchParams({
              Status: "QUERY03001",
              Message: "查無訂單-自訂訊息",
              ...buildFields(merId ?? "", params.Timestamp ?? ""),
            }).toString(),
          );
          return HttpResponse.json(envelope);
        }),
      );

      const err = await testProvider()
        .getPayment({ merTradeNo: "NOPE" })
        .catch((e) => e);

      expect((err as PaymentError).code).toBe("PROVIDER");
      expect((err as PaymentError).rawCode).toBe("QUERY03001");
      expect((err as PaymentError).rawMessage).toBe("查無訂單-自訂訊息");
      expect((err as PaymentError).raw).toEqual(envelope);
    },
  );

  it("falls back to lookup rawMessage when uncorrelated QUERY03001 omits Message", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY03001", "Status=QUERY03001&MerID=TESTMER01")),
      ),
    );
    const err = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("PROVIDER");
    expect((err as PaymentError).rawCode).toBe("QUERY03001");
    expect((err as PaymentError).rawMessage).toBe("查無符合訂單資料");
  });

  it("rejects cross-order or wrong-merchant signed paid payloads (inner SUCCESS and fallback)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(QUERY_JSON_PAID))));
    const errCrossMerTradeNo = await testProvider()
      .getPayment({ merTradeNo: "OTHER-ORDER" })
      .catch((e) => e);
    expect((errCrossMerTradeNo as PaymentError).code).toBe("PROVIDER");

    const errCrossTradeNo = await testProvider()
      .getPayment({ tradeNo: "UNI-OTHER" })
      .catch((e) => e);
    expect((errCrossTradeNo as PaymentError).code).toBe("PROVIDER");

    const wrongResultMerPayload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      Result: [
        {
          MerID: "OTHERMER",
          TradeNo: "UNI20260630000001",
          MerTradeNo: "ORDER-123",
          TradeStatus: "1",
        },
      ],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(wrongResultMerPayload))));
    const errWrongResultMer = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errWrongResultMer as PaymentError).code).toBe("PROVIDER");

    const fallbackCrossOrderPayload = JSON.stringify({
      MerID: MERCHANT,
      Result: [
        {
          TradeNo: "UNI-A",
          MerTradeNo: "ORDER-A",
          TradeStatus: "1",
        },
      ],
    });
    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(paySuccess(fallbackCrossOrderPayload))),
    );
    const errFallbackCross = await testProvider()
      .getPayment({ merTradeNo: "ORDER-B" })
      .catch((e) => e);
    expect((errFallbackCross as PaymentError).code).toBe("PROVIDER");

    const missingMerExplicitPayload = JSON.stringify({
      Status: "SUCCESS",
      Result: [{ TradeNo: "UNI-M1", MerTradeNo: "ORDER-M1", TradeStatus: "1" }],
    });
    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(paySuccess(missingMerExplicitPayload))),
    );
    const errMissingMerExplicit = await testProvider()
      .getPayment({ merTradeNo: "ORDER-M1" })
      .catch((e) => e);
    expect((errMissingMerExplicit as PaymentError).code).toBe("PROVIDER");

    const missingMerFallbackPayload = JSON.stringify({
      Result: [{ TradeNo: "UNI-M2", MerTradeNo: "ORDER-M2", TradeStatus: "1" }],
    });
    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(paySuccess(missingMerFallbackPayload))),
    );
    const errMissingMerFallback = await testProvider()
      .getPayment({ merTradeNo: "ORDER-M2" })
      .catch((e) => e);
    expect((errMissingMerFallback as PaymentError).code).toBe("PROVIDER");
  });

  it("does not report NOT_FOUND from an unsigned outer QUERY03001 alone (including empty string fields)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(payError("QUERY03001"))));

    const err = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("PROVIDER");
    expect((err as PaymentError).rawCode).toBe("QUERY03001");
    expect((err as PaymentError).rawMessage).toBe("查無符合訂單資料");

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({
          Status: "QUERY03001",
          MerID: MERCHANT,
          Version: "2.0",
          EncryptInfo: "",
          HashInfo: "",
        }),
      ),
    );
    const errEmptyStrings = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);
    expect((errEmptyStrings as PaymentError).code).toBe("PROVIDER");
    expect((errEmptyStrings as PaymentError).rawCode).toBe("QUERY03001");
  });

  it("maps observed real gateway DEF01005/DEF01007/DEF01002 codes accurately", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({
          Status: "DEF01005",
          MerID: "TESTMER01",
          Version: "2.0",
          EncryptInfo: "",
          HashInfo: "",
        }),
      ),
    );

    const err = await testProvider({ merchantId: "TESTMER01" })
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("AUTH");
    expect((err as PaymentError).rawCode).toBe("DEF01005");
    expect((err as PaymentError).rawMessage).toBe("查無符合商店資料");

    let envelopeHash: ReturnType<typeof signedEnvelope> | undefined;
    server.use(
      http.post(QUERY_URL, () => {
        envelopeHash = signedEnvelope("DEF01007", "Status=DEF01007&Message=Hash比對不符合");
        return HttpResponse.json(envelopeHash);
      }),
    );
    const errHash = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);
    expect((errHash as PaymentError).code).toBe("AUTH");
    expect((errHash as PaymentError).rawCode).toBe("DEF01007");
    expect((errHash as PaymentError).raw).toEqual(envelopeHash);

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("DEF01002", "Status=DEF01002&Message=資料解密失敗")),
      ),
    );
    const errDecrypt = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);
    expect((errDecrypt as PaymentError).code).toBe("PROVIDER");
    expect((errDecrypt as PaymentError).rawCode).toBe("DEF01002");
  });

  it("takes the decrypted Status over the outer one", async () => {
    server.use(
      http.post(QUERY_URL, async ({ request }) => {
        const { merId, params } = parseRequest(await request.text());
        return HttpResponse.json({
          ...signedEnvelope(
            "QUERY03001",
            queryNotFoundPayload({
              merId: merId ?? "",
              merTradeNo: params.MerTradeNo ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
          Status: "SUCCESS",
        });
      }),
    );

    const err = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("NOT_FOUND");
  });

  it("rejects a payload whose HashInfo does not match (same or different length), before decrypting", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({ ...paySuccess(QUERY_JSON_PAID), HashInfo: "0".repeat(64) }),
      ),
    );

    const err = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("AUTH");

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({ ...paySuccess(QUERY_JSON_PAID), HashInfo: "short" }),
      ),
    );
    const errShort = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errShort as PaymentError).code).toBe("AUTH");
  });

  it("rejects an encrypted payload that comes without HashInfo or with non-string HashInfo", async () => {
    const { HashInfo: _omit, ...noHash } = paySuccess(QUERY_JSON_PAID);
    server.use(http.post(QUERY_URL, () => HttpResponse.json(noHash)));

    const errMissing = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errMissing as PaymentError).code).toBe("AUTH");

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({ ...paySuccess(QUERY_JSON_PAID), HashInfo: 12345 }),
      ),
    );
    const errNonString = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errNonString as PaymentError).code).toBe("AUTH");
  });

  it("rejects an empty or whitespace decrypted payload or empty inner Status under outer SUCCESS", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess("   "))));

    const err = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("PROVIDER");

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(paySuccess(JSON.stringify({ Status: "", Result: [] }))),
      ),
    );
    const errEmptyStatus = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errEmptyStatus as PaymentError).code).toBe("PROVIDER");
  });

  it("rejects outer SUCCESS without EncryptInfo (missing or empty string)", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json({ Status: "SUCCESS" })));

    const err = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);

    expect((err as PaymentError).code).toBe("PROVIDER");

    server.use(
      http.post(QUERY_URL, () => HttpResponse.json({ Status: "SUCCESS", EncryptInfo: "" })),
    );
    const errEmpty = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errEmpty as PaymentError).code).toBe("PROVIDER");
  });

  it("rejects non-JSON or non-object HTTP 200 responses as PROVIDER and preserves raw body", async () => {
    server.use(http.post(QUERY_URL, () => new HttpResponse("<html>bad</html>", { status: 200 })));
    const errText = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errText as PaymentError).code).toBe("PROVIDER");
    expect((errText as PaymentError).raw).toBe("<html>bad</html>");

    server.use(http.post(QUERY_URL, () => HttpResponse.json(["unexpected"])));
    const errArray = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errArray as PaymentError).code).toBe("PROVIDER");
    expect((errArray as PaymentError).raw).toBe('["unexpected"]');
  });

  it("rejects decryption failures even when HashInfo matches", async () => {
    const malformedEncryptInfo = Buffer.from("no-separator", "utf8").toString("hex");
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: malformedEncryptInfo,
          HashInfo: payuniHashInfo(malformedEncryptInfo),
        }),
      ),
    );
    const errMalformed = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errMalformed as PaymentError).code).toBe("PROVIDER");
    expect((errMalformed as PaymentError).message).toContain("invalid_encrypted_format");

    const wrongKeyEncryptInfo = payuniEncrypt(
      QUERY_JSON_PAID,
      "99999999999999999999999999999999",
      IV,
    );
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: wrongKeyEncryptInfo,
          HashInfo: payuniHashInfo(wrongKeyEncryptInfo),
        }),
      ),
    );
    const errBadTag = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errBadTag as PaymentError).code).toBe("PROVIDER");
  });

  it("maps decrypted non-QUERY03001 error statuses accurately and preserves outer envelope raw", async () => {
    let envelopeValidation: ReturnType<typeof signedEnvelope> | undefined;
    server.use(
      http.post(QUERY_URL, () => {
        envelopeValidation = signedEnvelope(
          "QUERY02004",
          "Status=QUERY02004&Message=商店訂單編號，格式錯誤(英數字-_)",
        );
        return HttpResponse.json(envelopeValidation);
      }),
    );
    const errValidation = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((errValidation as PaymentError).code).toBe("VALIDATION");
    expect((errValidation as PaymentError).rawMessage).toBe("商店訂單編號，格式錯誤(英數字-_)");
    expect((errValidation as PaymentError).raw).toEqual(envelopeValidation);

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY01003", "Status=QUERY01003")),
      ),
    );
    const errDecrypt = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((errDecrypt as PaymentError).code).toBe("PROVIDER");

    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY99999", "Status=QUERY99999")),
      ),
    );
    const errUnknown = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((errUnknown as PaymentError).code).toBe("PROVIDER");
    expect((errUnknown as PaymentError).rawMessage).toBe("未知錯誤");
  });

  it("does not trust an outer Status (SUCCESS or error) when payload lacks Status or order data", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY03001", "Message=no-status")),
      ),
    );

    const errOuterErr = await testProvider()
      .getPayment({ merTradeNo: "NOPE" })
      .catch((e) => e);

    expect((errOuterErr as PaymentError).code).toBe("PROVIDER");
    expect((errOuterErr as PaymentError).rawCode).toBe("QUERY03001");

    server.use(
      http.post(QUERY_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", "Message=no-status"))),
    );
    const errOuterSuccessNoData = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((errOuterSuccessNoData as PaymentError).code).toBe("PROVIDER");

    const wrongMerPayload = JSON.stringify({
      MerID: "OTHERMER",
      Result: [{ TradeNo: "UNI10", MerTradeNo: "ORDER-10", TradeStatus: "1" }],
    });
    server.use(http.post(QUERY_URL, () => HttpResponse.json(paySuccess(wrongMerPayload))));
    const errWrongMer = await testProvider()
      .getPayment({ merTradeNo: "ORDER-10" })
      .catch((e) => e);
    expect((errWrongMer as PaymentError).code).toBe("PROVIDER");
  });

  it("maps QUERY01002 (HASH 不符) to AUTH", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.json(payError("QUERY01002"))));
    const err = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("AUTH");
  });

  it("wraps a non-2xx HTTP response as a PROVIDER error", async () => {
    server.use(http.post(QUERY_URL, () => new HttpResponse("oops", { status: 500 })));
    const err = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("PROVIDER");
    expect((err as PaymentError).rawCode).toBe("500");
  });

  it("wraps a transport failure or response body stream failure as a NETWORK error", async () => {
    server.use(http.post(QUERY_URL, () => HttpResponse.error()));
    const err = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("NETWORK");

    const brokenStream = new ReadableStream({
      start(controller) {
        controller.error(new Error("stream reset"));
      },
    });
    server.use(http.post(QUERY_URL, () => new HttpResponse(brokenStream, { status: 200 })));
    const streamErr = await testProvider()
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((streamErr as PaymentError).code).toBe("NETWORK");
  });

  it("rejects a SUCCESS payload carrying a conflicting Timestamp (PROVIDER)", async () => {
    server.use(
      http.post(QUERY_URL, () =>
        HttpResponse.json(
          paySuccess(
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Timestamp: "1",
              Result: [
                { MerID: MERCHANT, MerTradeNo: "ORDER-123", TradeNo: "UNI1", TradeStatus: "1" },
              ],
            }),
          ),
        ),
      ),
    );
    const err = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("PROVIDER");
  });
});

describe("PAYUNi getPayment — validation (no network)", () => {
  it("rejects when neither MerTradeNo nor TradeNo is given, or when both are given", async () => {
    // No handler registered: onUnhandledRequest:"error" would throw if it hit
    // the network, so this also proves we fail before sending.
    const err = await testProvider()
      .getPayment({})
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("VALIDATION");

    const errBoth = await testProvider()
      .getPayment({ merTradeNo: "ORDER-123", tradeNo: "UNI-123" })
      .catch((e) => e);
    expect((errBoth as PaymentError).code).toBe("VALIDATION");
  });

  it("rejects with AUTH when credentials are missing or whitespace-only", async () => {
    const err = await testProvider({ merchantId: undefined, hashKey: undefined, hashIv: undefined })
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((err as PaymentError).code).toBe("AUTH");

    const errBlank = await testProvider({ merchantId: "   ", hashKey: KEY, hashIv: IV })
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((errBlank as PaymentError).code).toBe("AUTH");

    const errBadLen = await testProvider({ merchantId: MERCHANT, hashKey: "short", hashIv: IV })
      .getPayment({ merTradeNo: "x" })
      .catch((e) => e);
    expect((errBadLen as PaymentError).code).toBe("AUTH");
  });
});

describe("PAYUNi capabilities", () => {
  it("declares create, get and refund", () => {
    const provider = testProvider();
    expect(supports(provider.capabilities, "CREATE_PAYMENT")).toBe(true);
    expect(supports(provider.capabilities, "GET_PAYMENT")).toBe(true);
    expect(supports(provider.capabilities, "REFUND_PAYMENT")).toBe(true);
  });
});

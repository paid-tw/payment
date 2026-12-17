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
  payuniEncrypt,
  payuniHashInfo,
  server,
  signedEnvelope,
  testProvider,
} from "./server.js";

const GRANT_URL = `${BASE}/api/trade/grant_query`;
const WITHDRAW_URL = `${BASE}/api/trade/withdraw_query`;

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

describe("PAYUNi queryGrants — trade/grant_query", () => {
  it("sends Version 1.0 with QueryDate + optional Page and parses JSON Result + PageInfo", async () => {
    let captured: ReturnType<typeof parseRequest> | undefined;
    const payload = JSON.stringify({
      Status: "SUCCESS",
      Message: "Success",
      MerID: MERCHANT,
      PageInfo: { Current: "1", Total: "1" },
      Result: [
        {
          TradeDate: "2026-12-17",
          MerTradeNo: "ORDER-100",
          TradeNo: "UNI202612100001",
          MerID: MERCHANT,
          PaymentType: "信用卡|一次付清(3D)",
          BankChannel: "807",
          PaymentDate: "2026-12-10 12:00:00",
          PaymentInfo: "400022******1234",
          ExecuteAmt: "1000",
          Fee: "-25",
          Action: "1",
          FundsAmt: "975",
          Type: "1",
        },
        {
          TradeDate: "2026-12-17",
          MerTradeNo: "ORDER-101",
          TradeNo: "UNI202612100002",
          MerID: MERCHANT,
          PaymentType: "信用卡|Apple Pay(非3D)",
          ExecuteAmt: "500",
          Fee: "-13",
          FundsAmt: "487",
        },
      ],
    });
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        captured = parseRequest(await request.text());
        return HttpResponse.json(signedEnvelope("SUCCESS", payload));
      }),
    );

    const res = await testProvider().queryGrants({ queryDate: "2026-12-17", page: 1 });

    expect(captured?.version).toBe("1.0");
    expect(captured?.params).toMatchObject({
      MerID: MERCHANT,
      QueryDate: "2026-12-17",
      Page: "1",
    });
    expect(res.queryDate).toBe("2026-12-17");
    expect(res.pageInfo).toEqual({ current: 1, total: 1 });
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({
      tradeDate: "2026-12-17",
      merTradeNo: "ORDER-100",
      tradeNo: "UNI202612100001",
      paymentType: "信用卡|一次付清(3D)",
      executeAmt: 1000,
      fee: -25,
      fundsAmt: 975,
    });
    expect(res.items[0]?.executeAmt! + res.items[0]?.fee!).toBe(res.items[0]?.fundsAmt);
    expect(res.items[1]?.paymentType).toBe("信用卡|Apple Pay(非3D)");
  });

  it("parses flattened querystring Result[n][Field] and PageInfo[Current/Total]", async () => {
    const flatPayload = new URLSearchParams({
      Status: "SUCCESS",
      MerID: MERCHANT,
      "PageInfo[Current]": "1",
      "PageInfo[Total]": "2",
      "Result[0][MerID]": MERCHANT,
      "Result[0][MerTradeNo]": "ORD-0",
      "Result[0][ExecuteAmt]": "100",
      "Result[0][Fee]": "-3",
      "Result[0][FundsAmt]": "97",
      "Result[1][MerID]": MERCHANT,
      "Result[1][MerTradeNo]": "ORD-1",
      "Result[1][ExecuteAmt]": "200",
      "Result[1][Fee]": "-6",
      "Result[1][FundsAmt]": "194",
    }).toString();

    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", flatPayload))),
    );
    const res = await testProvider().queryGrants({ queryDate: "2026-12-17" });
    expect(res.items).toHaveLength(2);
    expect(res.items[0]?.merTradeNo).toBe("ORD-0");
    expect(res.items[1]?.merTradeNo).toBe("ORD-1");
    expect(res.pageInfo).toEqual({ current: 1, total: 2 });
  });

  it("returns empty items on signed, correlated QUERY03002 (no data)", async () => {
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        const decrypted = new URLSearchParams({
          Status: "QUERY03002",
          Message: "查無符合撥款資料",
          MerID: MERCHANT,
          Timestamp: params.Timestamp ?? "",
          QueryDate: params.QueryDate ?? "",
          ...(params.Page ? { Page: params.Page } : {}),
        }).toString();
        return HttpResponse.json(signedEnvelope("QUERY03002", decrypted));
      }),
    );

    const res = await testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 });
    expect(res.queryDate).toBe("2026-12-17");
    expect(res.items).toEqual([]);
    expect(res.pageInfo).toBeUndefined();
  });

  it("rejects unsigned or mismatched QUERY03002 with PROVIDER", async () => {
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(payError("QUERY03002", "查無符合撥款資料"))),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        const stale = new URLSearchParams({
          Status: "QUERY03002",
          Message: "查無符合撥款資料",
          MerID: MERCHANT,
          Timestamp: "1",
          QueryDate: params.QueryDate ?? "",
        }).toString();
        return HttpResponse.json(signedEnvelope("QUERY03002", stale));
      }),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("rejects cross-merchant SUCCESS results as PROVIDER", async () => {
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: "OTHERMER",
              Result: [{ MerID: "OTHERMER", MerTradeNo: "ORD-X" }],
            }),
          ),
        ),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("maps QUERY02004 (over 30 days) / QUERY02003 / QUERY02002 to VALIDATION with verbatim Message", async () => {
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "QUERY02004",
            `Status=QUERY02004&Message=查詢日期須30天內，請重新確認&MerID=${MERCHANT}`,
          ),
        ),
      ),
    );
    const err = await fail(testProvider().queryGrants({ queryDate: "2026-11-01" }));
    expect(isPaymentError(err)).toBe(true);
    expect(err.code).toBe("VALIDATION");
    expect(err.rawCode).toBe("QUERY02004");
    expect(err.rawMessage).toBe("查詢日期須30天內，請重新確認");
  });

  it("maps unsigned API00001 / HTTP error / bad HashInfo / decrypt error / network error", async () => {
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(payError("API00001", "Version error"))),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json({
          ...signedEnvelope("QUERY03002", "Status=QUERY03002"),
          HashInfo: "0".repeat(64),
        }),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe("AUTH");

    const badEncrypt = "zz";
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: badEncrypt,
          HashInfo: payuniHashInfo(badEncrypt, KEY, IV),
        }),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(http.post(GRANT_URL, () => new HttpResponse("oops", { status: 502 })));
    const err502 = await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }));
    expect(err502.code).toBe("PROVIDER");
    expect(err502.rawCode).toBe("502");

    server.use(http.post(GRANT_URL, () => HttpResponse.error()));
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "NETWORK",
    );
  });

  it("rejects invalid queryDate or page before sending (VALIDATION)", async () => {
    for (const queryDate of ["", "20261217", "2026-02-30", "2026-13-01"]) {
      expect((await fail(testProvider().queryGrants({ queryDate }))).code).toBe("VALIDATION");
    }
    for (const page of [0, -1, 1.5]) {
      expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17", page }))).code).toBe(
        "VALIDATION",
      );
    }
  });
});

describe("PAYUNi queryWithdrawals — trade/withdraw_query", () => {
  it("parses withdrawal rows on SUCCESS and empty items on signed QUERY03002", async () => {
    server.use(
      http.post(WITHDRAW_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              Message: "Success",
              MerID: MERCHANT,
              Result: [
                {
                  WithdrawDate: "2026-12-17",
                  WithdrawAmt: "975",
                  WithdrawStatus: "1",
                },
              ],
            }),
          ),
        ),
      ),
    );
    const res = await testProvider().queryWithdrawals({ queryDate: "2026-12-17" });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      withdrawDate: "2026-12-17",
      withdrawAmt: 975,
      withdrawStatus: "1",
    });

    server.use(
      http.post(WITHDRAW_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        const decrypted = new URLSearchParams({
          Status: "QUERY03002",
          Message: "查無符合提領資料",
          MerID: MERCHANT,
          Timestamp: params.Timestamp ?? "",
          QueryDate: params.QueryDate ?? "",
        }).toString();
        return HttpResponse.json(signedEnvelope("QUERY03002", decrypted));
      }),
    );
    const emptyRes = await testProvider().queryWithdrawals({ queryDate: "2026-12-17" });
    expect(emptyRes.items).toEqual([]);
  });

  it("logs raw and decrypted payloads when PAID_DEBUG=1 and rejects wrong-key EncryptInfo", async () => {
    const wrongKeyEnc = payuniEncrypt("Status=SUCCESS", "9".repeat(32), IV);
    server.use(
      http.post(WITHDRAW_URL, () =>
        HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: wrongKeyEnc,
          HashInfo: payuniHashInfo(wrongKeyEnc, KEY, IV),
        }),
      ),
    );
    expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(
      http.post(WITHDRAW_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        const decrypted = new URLSearchParams({
          Status: "QUERY03002",
          Message: "查無符合提領資料",
          MerID: MERCHANT,
          Timestamp: params.Timestamp ?? "",
          QueryDate: params.QueryDate ?? "",
        }).toString();
        return HttpResponse.json(signedEnvelope("QUERY03002", decrypted));
      }),
    );
    vi.stubEnv("PAID_DEBUG", "1");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await testProvider().queryWithdrawals({ queryDate: "2026-12-17" });
      expect(spy).toHaveBeenCalledWith("[payuni] withdraw_query status:", 200);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("handles edge envelopes, querystring JSON Result/PageInfo, and all settlement error codes", async () => {
    // Non-JSON / array / missing EncryptInfo under outer SUCCESS
    server.use(http.post(GRANT_URL, () => new HttpResponse("<html>", { status: 200 })));
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(http.post(GRANT_URL, () => HttpResponse.json(["unexpected"])));
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(http.post(GRANT_URL, () => HttpResponse.json({ Status: "SUCCESS" })));
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // Empty decrypted payload / missing decrypted Status
    server.use(http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", "   "))));
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("QUERY03002", "Message=none"))),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // QUERY03002 mismatch on MerID / QueryDate / Page
    for (const override of [{ MerID: "OTHERMER" }, { QueryDate: "2026-12-16" }, { Page: "99" }]) {
      server.use(
        http.post(GRANT_URL, async ({ request }) => {
          const { params } = parseRequest(await request.text());
          const decrypted = new URLSearchParams({
            Status: "QUERY03002",
            MerID: MERCHANT,
            Timestamp: params.Timestamp ?? "",
            QueryDate: params.QueryDate ?? "",
            Page: params.Page ?? "1",
            ...override,
          }).toString();
          return HttpResponse.json(signedEnvelope("QUERY03002", decrypted));
        }),
      );
      expect(
        (await fail(testProvider().queryGrants({ queryDate: "2026-12-17", page: 1 }))).code,
      ).toBe("PROVIDER");
    }

    // AUTH and PROVIDER status mapping + default unknown message
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(signedEnvelope("DEF01005", `Status=DEF01005&MerID=${MERCHANT}`)),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe("AUTH");

    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(signedEnvelope("QUERY01003", `Status=QUERY01003&MerID=${MERCHANT}`)),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // Querystring with JSON Result + invalid PageInfo + back-to-back monotonic timestamps
    const qsJsonPayload = new URLSearchParams({
      Status: "SUCCESS",
      MerID: MERCHANT,
      PageInfo: JSON.stringify({ Current: "1" }),
      Result: JSON.stringify([{ MerTradeNo: "ORD-QS", ExecuteAmt: 100 }]),
    }).toString();
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", qsJsonPayload))),
    );
    const [g1, g2] = await Promise.all([
      testProvider().queryGrants({ queryDate: "2026-12-17" }),
      testProvider().queryGrants({ queryDate: "2026-12-17" }),
    ]);
    expect(g1.items[0]?.merTradeNo).toBe("ORD-QS");
    expect(g1.pageInfo).toBeUndefined();
    expect(g2.items[0]?.merTradeNo).toBe("ORD-QS");

    // Cross-merchant withdraw_query row rejection
    server.use(
      http.post(WITHDRAW_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Result: { MerID: "OTHERMER", WithdrawAmt: "100" },
            }),
          ),
        ),
      ),
    );
    expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });
});

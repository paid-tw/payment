import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isPaymentError, PaymentError } from "@paid-tw/payment";
import { createPayuniProvider } from "../index.js";
import { queryPayuniGrants, queryPayuniWithdrawals } from "../settlement.js";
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
import { grantNoDataPayload, withdrawNoDataPayload } from "./fixtures.js";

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
    expect((res.items[0]?.executeAmt ?? 0) + (res.items[0]?.fee ?? 0)).toBe(res.items[0]?.fundsAmt);
    expect(res.items[1]?.paymentType).toBe("信用卡|Apple Pay(非3D)");
  });

  it("parses flattened querystring Result[n][Field] and PageInfo[Current/Total]", async () => {
    const flatPayload = new URLSearchParams({
      Status: "SUCCESS",
      MerID: MERCHANT,
      "PageInfo[Current]": "1",
      "PageInfo[Total]": "2",
      "Result[0][MerID]": MERCHANT,
      "Result[0][TradeDate]": "2026-12-17",
      "Result[0][MerTradeNo]": "ORD-0",
      "Result[0][ExecuteAmt]": "100",
      "Result[0][Fee]": "-3",
      "Result[0][FundsAmt]": "97",
      "Result[1][MerID]": MERCHANT,
      "Result[1][TradeDate]": "2026-12-17",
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

  it("sends explicit Page=1 for default grant queries and returns empty items on correlated sandbox-derived QUERY03002", async () => {
    const sentPages: Array<string | undefined> = [];
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        sentPages.push(params.Page);
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            grantNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
              page: params.Page,
            }),
          ),
        );
      }),
    );

    const unpaged = await testProvider().queryGrants({ queryDate: "2026-12-17" });
    expect(unpaged.queryDate).toBe("2026-12-17");
    expect(unpaged.items).toEqual([]);
    expect(unpaged.pageInfo).toBeUndefined();

    const paged = await testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 });
    expect(paged.queryDate).toBe("2026-12-17");
    expect(paged.items).toEqual([]);
    expect(paged.pageInfo).toBeUndefined();
    expect(sentPages).toEqual(["1", "2"]);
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
        const stale = grantNoDataPayload({
          merId: MERCHANT,
          queryDate: params.QueryDate ?? "",
          timestamp: "1",
        });
        return HttpResponse.json(signedEnvelope("QUERY03002", stale));
      }),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("rejects reflected request envelopes that rely on unsigned outer Status: SUCCESS", async () => {
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        return HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: body.get("EncryptInfo"),
          HashInfo: body.get("HashInfo"),
        });
      }),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    server.use(
      http.post(WITHDRAW_URL, async ({ request }) => {
        const body = new URLSearchParams(await request.text());
        return HttpResponse.json({
          Status: "SUCCESS",
          EncryptInfo: body.get("EncryptInfo"),
          HashInfo: body.get("HashInfo"),
        });
      }),
    );
    expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("rejects signed SUCCESS responses with conflicting QueryDate, Timestamp, Page, or PageInfo", async () => {
    for (const override of [
      { QueryDate: "2026-12-16" },
      { Timestamp: "1" },
      { Page: "2" },
      { PageInfo: { Current: "2", Total: "3" } },
    ]) {
      server.use(
        http.post(GRANT_URL, async ({ request }) => {
          const { params } = parseRequest(await request.text());
          return HttpResponse.json(
            signedEnvelope(
              "SUCCESS",
              JSON.stringify({
                Status: "SUCCESS",
                MerID: MERCHANT,
                QueryDate: params.QueryDate,
                Timestamp: params.Timestamp,
                Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", ExecuteAmt: "100" }],
                ...override,
              }),
            ),
          );
        }),
      );
      expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }

    for (const withdrawOverride of [
      { QueryDate: "2026-12-16" },
      { Timestamp: "1" },
      { Page: "1" },
      { PageInfo: { Current: "1", Total: "1" } },
    ]) {
      server.use(
        http.post(WITHDRAW_URL, async ({ request }) => {
          const { params } = parseRequest(await request.text());
          return HttpResponse.json(
            signedEnvelope(
              "SUCCESS",
              JSON.stringify({
                Status: "SUCCESS",
                MerID: MERCHANT,
                QueryDate: params.QueryDate,
                Timestamp: params.Timestamp,
                Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "100" }],
                ...withdrawOverride,
              }),
            ),
          );
        }),
      );
      expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }
  });

  it("prevents same-second timestamp reuse across endpoints/pages and rejects swapped QUERY03002 replies", async () => {
    const seenTimestamps: string[] = [];
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        seenTimestamps.push(params.Timestamp ?? "");
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            grantNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
              page: params.Page,
            }),
          ),
        );
      }),
      http.post(WITHDRAW_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        seenTimestamps.push(params.Timestamp ?? "");
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            withdrawNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
        );
      }),
    );

    await Promise.all([
      testProvider().queryGrants({ queryDate: "2026-12-17" }),
      testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 }),
      testProvider().queryWithdrawals({ queryDate: "2026-12-17" }),
    ]);
    expect(new Set(seenTimestamps).size).toBe(3);

    // A signed withdraw_query QUERY03002 (no Page) with exact same Timestamp cannot pass default queryGrants
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        expect(params.Page).toBe("1");
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            withdrawNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
        );
      }),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // A signed Page=2 QUERY03002 swapped into a default queryGrants() call must reject
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            grantNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
              page: "2",
            }),
          ),
        );
      }),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // A signed grant QUERY03002 with Page=1 swapped into queryWithdrawals() must reject
    server.use(
      http.post(WITHDRAW_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            grantNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
              page: "1",
            }),
          ),
        );
      }),
    );
    expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("snapshots input.page before await so in-flight mutation cannot mis-send or mis-validate", async () => {
    const req = { queryDate: "2026-12-17", page: 1 };
    let sentPage: string | undefined;
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        sentPage = params.Page;
        req.page = 2;
        return HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              PageInfo: { Current: "1", Total: "2" },
              Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
            }),
          ),
        );
      }),
    );

    const res = await testProvider().queryGrants(req);
    expect(sentPage).toBe("1");
    expect(res.pageInfo).toEqual({ current: 1, total: 2 });
  });

  it("requires authenticated date correlation on SUCCESS (echoed QueryDate or matching row dates)", async () => {
    // Omitting QueryDate & Timestamp succeeds when PageInfo binds the page and every row carries a matching date (including timestamps)
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              PageInfo: { Current: "1", Total: "1" },
              Result: [
                { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" },
                { MerID: MERCHANT, MerTradeNo: "ORD-2", TradeDate: "2026/12/17 12:00:00" },
              ],
            }),
          ),
        ),
      ),
      http.post(WITHDRAW_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "500" }],
            }),
          ),
        ),
      ),
    );
    expect((await testProvider().queryGrants({ queryDate: "2026-12-17" })).items).toHaveLength(2);
    expect((await testProvider().queryWithdrawals({ queryDate: "2026-12-17" })).items).toHaveLength(
      1,
    );

    // Reject grant SUCCESS lacking QueryDate & row dates, partial row dates, conflicting dates, or unparseable dates
    for (const badGrantDatePayload of [
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" },
          { MerID: MERCHANT, MerTradeNo: "ORD-2" },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-16" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        QueryDate: "2026-12-17",
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-16" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "not-a-date" }],
      },
    ]) {
      server.use(
        http.post(GRANT_URL, () =>
          HttpResponse.json(signedEnvelope("SUCCESS", JSON.stringify(badGrantDatePayload))),
        ),
      );
      expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }

    // Reject withdrawal SUCCESS lacking date correlation or with wrong row WithdrawDate
    for (const badWithdrawDatePayload of [
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, Amt: "500" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-16", Amt: "500" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        QueryDate: "2026-12-17",
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-16", Amt: "500" }],
      },
    ]) {
      server.use(
        http.post(WITHDRAW_URL, () =>
          HttpResponse.json(signedEnvelope("SUCCESS", JSON.stringify(badWithdrawDatePayload))),
        ),
      );
      expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }
  });

  it("requires signed Page, PageInfo, or exact request Timestamp on grant SUCCESS (prevents page-1 replay into page >= 2)", async () => {
    const unboundGrantSuccess = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      QueryDate: "2026-12-17",
      Result: [
        { MerID: MERCHANT, MerTradeNo: "ORD-P1", TradeDate: "2026-12-17", ExecuteAmt: "100" },
      ],
    });
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", unboundGrantSuccess))),
    );
    expect(
      (await fail(testProvider().queryGrants({ queryDate: "2026-12-17", page: 1 }))).code,
    ).toBe("PROVIDER");
    expect(
      (await fail(testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 }))).code,
    ).toBe("PROVIDER");

    // Signed page-1 reply carrying PageInfo.Current=1 cannot satisfy page=2
    const page1Payload = JSON.stringify({
      Status: "SUCCESS",
      MerID: MERCHANT,
      QueryDate: "2026-12-17",
      PageInfo: { Current: "1", Total: "2" },
      Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-P1", TradeDate: "2026-12-17" }],
    });
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", page1Payload))),
    );
    expect(
      (await fail(testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 }))).code,
    ).toBe("PROVIDER");

    // Matching echoed Page="2" (without PageInfo or Timestamp) succeeds for page=2
    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Page: "2",
              Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-P2", TradeDate: "2026-12-17" }],
            }),
          ),
        ),
      ),
    );
    const byPage = await testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 });
    expect(byPage.items[0]?.merTradeNo).toBe("ORD-P2");

    // Matching exact request Timestamp (without Page or PageInfo) succeeds for page=2
    server.use(
      http.post(GRANT_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Timestamp: params.Timestamp,
              Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-P2-TS", TradeDate: "2026-12-17" }],
            }),
          ),
        );
      }),
    );
    const byTs = await testProvider().queryGrants({ queryDate: "2026-12-17", page: 2 });
    expect(byTs.items[0]?.merTradeNo).toBe("ORD-P2-TS");
  });

  it("rejects malformed Result or PageInfo payloads instead of returning empty/partial data", async () => {
    for (const badBody of [
      { Status: "SUCCESS", MerID: MERCHANT, PageInfo: { Current: "1", Total: "1" } },
      { Status: "SUCCESS", MerID: MERCHANT, PageInfo: { Current: "1", Total: "1" }, Result: null },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: "not-json",
      },
      { Status: "SUCCESS", MerID: MERCHANT, PageInfo: { Current: "1", Total: "1" }, Result: [] },
      { Status: "SUCCESS", MerID: MERCHANT, PageInfo: { Current: "1", Total: "1" }, Result: {} },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [null],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: ["bad"],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }, "bad"],
      },
      { Status: "SUCCESS", MerID: MERCHANT, PageInfo: { Current: "1", Total: "1" }, Result: [{}] },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        QueryDate: "2026-12-17",
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ Foo: "bar" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", ExecuteAmt: "abc" },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", ExecuteAmt: "   " },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", ExecuteAmt: "12.5" },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", ExecuteAmt: 12.5 },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          { MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", ExecuteAmt: "1e3" },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          {
            MerID: MERCHANT,
            MerTradeNo: "ORD-1",
            TradeDate: "2026-12-17",
            ExecuteAmt: "9007199254740993",
          },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [
          {
            MerID: MERCHANT,
            MerTradeNo: "ORD-1",
            TradeDate: "2026-12-17",
            ExecuteAmt: 9007199254740992 * 2,
          },
        ],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17", Fee: {} }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "9007199254740993", Total: "9007199254740993" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: 1.5, Total: 2 },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "2", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: { Current: "0", Total: "1" },
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        PageInfo: "bad",
        Result: [{ MerID: MERCHANT, MerTradeNo: "ORD-1", TradeDate: "2026-12-17" }],
      },
    ]) {
      server.use(
        http.post(GRANT_URL, () =>
          HttpResponse.json(signedEnvelope("SUCCESS", JSON.stringify(badBody))),
        ),
      );
      expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }

    for (const badWithdraw of [
      { Status: "SUCCESS", MerID: MERCHANT, Result: [] },
      { Status: "SUCCESS", MerID: MERCHANT, QueryDate: "2026-12-17", Result: [{ Foo: "bar" }] },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "abc" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "   " }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "12.5" }],
      },
      {
        Status: "SUCCESS",
        MerID: MERCHANT,
        Result: [{ MerID: MERCHANT, WithdrawDate: "2026-12-17", Amt: "9007199254740993" }],
      },
    ]) {
      server.use(
        http.post(WITHDRAW_URL, () =>
          HttpResponse.json(signedEnvelope("SUCCESS", JSON.stringify(badWithdraw))),
        ),
      );
      expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }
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
              QueryDate: "2026-12-17",
              PageInfo: { Current: "1", Total: "1" },
              Result: [{ MerID: "OTHERMER", MerTradeNo: "ORD-X", TradeDate: "2026-12-17" }],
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

  it("normalizes credential, key-length, HTTP, body-read, non-string status, HashInfo, decrypt, and network failures", async () => {
    // Missing/blank credentials reject asynchronously rather than throwing synchronously
    const unconfigured = createPayuniProvider({ merchantId: "", hashKey: "", hashIv: "" });
    const gCredErr = await unconfigured.queryGrants({ queryDate: "2026-12-17" }).catch((e) => e);
    expect(isPaymentError(gCredErr)).toBe(true);
    expect((gCredErr as PaymentError).code).toBe("AUTH");
    const wCredErr = await unconfigured
      .queryWithdrawals({ queryDate: "2026-12-17" })
      .catch((e) => e);
    expect(isPaymentError(wCredErr)).toBe(true);
    expect((wCredErr as PaymentError).code).toBe("AUTH");

    // Bad key byte length via provider and direct settlement helper -> AUTH PaymentError
    expect(
      (await fail(testProvider({ hashKey: "short" }).queryGrants({ queryDate: "2026-12-17" })))
        .code,
    ).toBe("AUTH");
    expect(
      (
        await fail(
          queryPayuniGrants(
            { origin: BASE, merchantId: MERCHANT, hashKey: "short", hashIv: IV },
            { queryDate: "2026-12-17" },
          ),
        )
      ).code,
    ).toBe("AUTH");
    expect(
      (
        await fail(
          queryPayuniWithdrawals(
            { origin: BASE, merchantId: MERCHANT, hashKey: KEY, hashIv: "short" },
            { queryDate: "2026-12-17" },
          ),
        )
      ).code,
    ).toBe("AUTH");

    // Unsigned outer errors (even QUERY02004 / DEF01005 / API00001) classify as PROVIDER and retain diagnostics
    for (const [code, msg] of [
      ["QUERY02004", "查詢日期須30天內，請重新確認"],
      ["DEF01005", "查無符合商店資料"],
      ["API00001", "Version error"],
    ] as const) {
      const outer = payError(code, msg);
      server.use(http.post(GRANT_URL, () => HttpResponse.json(outer)));
      const err = await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }));
      expect(err.code).toBe("PROVIDER");
      expect(err.rawCode).toBe(code);
      expect(err.rawMessage).toBe(msg);
      expect(err.raw).toEqual(outer);
    }

    // Non-string outer Status/Message normalize cleanly as PROVIDER without TypeError
    for (const outer of [{ Status: 400 }, { Status: 400, Message: 123 }]) {
      server.use(http.post(GRANT_URL, () => HttpResponse.json(outer)));
      expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
        "PROVIDER",
      );
    }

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

    // Body-read stream failure normalizes to NETWORK
    const brokenStream = new ReadableStream({
      start(controller) {
        controller.error(new Error("stream aborted mid-body"));
      },
    });
    server.use(http.post(GRANT_URL, () => new HttpResponse(brokenStream, { status: 200 })));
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
  it("parses withdrawal rows on SUCCESS and empty items on sandbox-derived QUERY03002", async () => {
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
                  ProcessNo: "W202612170001",
                  MerID: MERCHANT,
                  MerName: "Test Shop",
                  WithdrawType: "1",
                  WithdrawInfo: "807-1234",
                  Amt: "975",
                  Fee: "-15",
                  WithdrawStatus: "1",
                  BankDate: "2026-12-18",
                  BankErrMsg: "-",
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
      processNo: "W202612170001",
      merId: MERCHANT,
      merName: "Test Shop",
      withdrawType: "1",
      withdrawInfo: "807-1234",
      withdrawAmt: 975,
      fee: -15,
      withdrawStatus: "1",
      bankDate: "2026-12-18",
      bankErrMsg: "-",
    });

    server.use(
      http.post(WITHDRAW_URL, async ({ request }) => {
        const { params } = parseRequest(await request.text());
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            withdrawNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
        );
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
        return HttpResponse.json(
          signedEnvelope(
            "QUERY03002",
            withdrawNoDataPayload({
              merId: MERCHANT,
              queryDate: params.QueryDate ?? "",
              timestamp: params.Timestamp ?? "",
            }),
          ),
        );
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
    // Non-JSON / array / missing EncryptInfo under outer SUCCESS or QUERY03002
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

    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(payError("QUERY03002", "查無符合撥款資料"))),
    );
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

    server.use(
      http.post(GRANT_URL, () =>
        HttpResponse.json(signedEnvelope("ERR99", `Status=ERR99&Message=other&MerID=${MERCHANT}`)),
      ),
    );
    expect((await fail(testProvider().queryGrants({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );

    // Querystring with JSON Result + valid PageInfo + single-object Result
    const qsJsonPayload = new URLSearchParams({
      Status: "SUCCESS",
      MerID: MERCHANT,
      PageInfo: JSON.stringify({ Current: "1", Total: "1" }),
      Result: JSON.stringify({
        MerTradeNo: "ORD-QS",
        TradeDate: "2026-12-17",
        ExecuteAmt: 100,
      }),
    }).toString();
    server.use(
      http.post(GRANT_URL, () => HttpResponse.json(signedEnvelope("SUCCESS", qsJsonPayload))),
    );
    const g1 = await testProvider().queryGrants({ queryDate: "2026-12-17" });
    expect(g1.items[0]?.merTradeNo).toBe("ORD-QS");
    expect(g1.pageInfo).toEqual({ current: 1, total: 1 });

    // Cross-merchant withdraw_query row rejection
    server.use(
      http.post(WITHDRAW_URL, () =>
        HttpResponse.json(
          signedEnvelope(
            "SUCCESS",
            JSON.stringify({
              Status: "SUCCESS",
              MerID: MERCHANT,
              Result: { MerID: "OTHERMER", Amt: "100" },
            }),
          ),
        ),
      ),
    );
    expect((await fail(testProvider().queryWithdrawals({ queryDate: "2026-12-17" }))).code).toBe(
      "PROVIDER",
    );
  });

  it("retains unexpired per-merchant timestamps across >1024 other merchants and prunes only expired entries", async () => {
    const merchant = "EVICTMER01";
    const baseMs = Date.now();
    let currentMs = baseMs;
    const issued: string[] = [];
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentMs);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const rawBody = init?.body instanceof URLSearchParams ? init.body.toString() : "";
      issued.push(parseRequest(rawBody).params.Timestamp ?? "");
      return new Response("probe", { status: 502 });
    });
    try {
      await queryPayuniWithdrawals(
        { origin: BASE, merchantId: merchant, hashKey: KEY, hashIv: IV },
        { queryDate: "2026-12-17" },
      ).catch(() => {});
      const ts1 = issued.at(-1) ?? "";

      for (let i = 0; i < 1025; i++) {
        await queryPayuniWithdrawals(
          { origin: BASE, merchantId: `OTHER-${i}`, hashKey: KEY, hashIv: IV },
          { queryDate: "2026-12-17" },
        ).catch(() => {});
      }

      await queryPayuniWithdrawals(
        { origin: BASE, merchantId: merchant, hashKey: KEY, hashIv: IV },
        { queryDate: "2026-12-17" },
      ).catch(() => {});
      const ts2 = issued.at(-1) ?? "";
      expect(Number(ts2)).toBeGreaterThan(Number(ts1));

      // Advance clock past issued timestamps so expired entries are pruned cleanly on next call
      currentMs = baseMs + 10_000;
      await queryPayuniWithdrawals(
        { origin: BASE, merchantId: merchant, hashKey: KEY, hashIv: IV },
        { queryDate: "2026-12-17" },
      ).catch(() => {});
      const ts3 = issued.at(-1) ?? "";
      expect(Number(ts3)).toBeGreaterThan(Number(ts2));
    } finally {
      nowSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});

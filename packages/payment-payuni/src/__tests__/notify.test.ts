import { describe, expect, it } from "vitest";
import { isPaymentError, PaymentError } from "@paid-tw/payment";
import { verifyPayuniPaymentNotify } from "../notify.js";
import { IV, KEY, MERCHANT, payuniEncrypt, payuniHashInfo, testProvider } from "./server.js";
import { NOTIFY_CARD_FAILED, NOTIFY_CARD_PAID, NOTIFY_WALLET_APPLEPAY_PAID } from "./fixtures.js";

/** A NotifyURL / ReturnURL form body as PAYUNi posts it: outer fields + encrypted payload. */
function notifyBody(
  payload: string,
  opts: { key?: string; merId?: string; outerStatus?: string } = {},
) {
  const encryptInfo = payuniEncrypt(payload, opts.key ?? KEY, IV);
  return new URLSearchParams({
    Status: opts.outerStatus ?? "SUCCESS",
    MerID: opts.merId ?? MERCHANT,
    Version: "2.0",
    EncryptInfo: encryptInfo,
    HashInfo: payuniHashInfo(encryptInfo, opts.key ?? KEY, IV),
  }).toString();
}

const creds = { hashKey: KEY, hashIv: IV, merchantId: MERCHANT };
const fail = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return err as PaymentError;
  }
  throw new Error("expected a PaymentError");
};

describe("PAYUNi notify — paid, wallet, and failed payments", () => {
  it("verifies and normalizes a paid card notify", () => {
    const n = verifyPayuniPaymentNotify(notifyBody(NOTIFY_CARD_PAID), creds);

    expect(n.success).toBe(true);
    expect(n.status).toBe("SUCCESS");
    expect(n.tradeStatus).toBe("paid");
    expect(n.merchantId).toBe(MERCHANT);
    expect(n.merTradeNo).toBe("ORDER-123");
    expect(n.tradeNo).toBe("UNI20260630000001");
    expect(n.amount).toBe(100);
    expect(n.method).toBe("card");
    expect(n.paymentType).toBe("1");
    expect(n.paidAt).toBe("2026-06-30 12:00:00");
    expect(n.card).toEqual({
      card6No: undefined,
      card4No: "1234",
      authCode: "123456",
      cardBank: "807",
      authType: "1",
    });
    expect(n.raw.decrypted.TradeStatus).toBe("1");
  });

  it("maps wallet AuthType in notify (Apple Pay = 4) and retains card extras", () => {
    const n = verifyPayuniPaymentNotify(notifyBody(NOTIFY_WALLET_APPLEPAY_PAID), creds);

    expect(n.success).toBe(true);
    expect(n.method).toBe("applepay");
    expect(n.paymentType).toBe("1");
    expect(n.card).toEqual({
      card6No: undefined,
      card4No: "1234",
      authCode: "123456",
      cardBank: "807",
      authType: "4",
    });
  });

  it("omits card extras for non-card payment types (e.g. ATM)", () => {
    const atmPayload = NOTIFY_CARD_PAID.replace("PaymentType=1", "PaymentType=2");
    const n = verifyPayuniPaymentNotify(notifyBody(atmPayload), creds);

    expect(n.method).toBe("atm");
    expect(n.card).toBeUndefined();
  });

  it("reports a declined card notify (CREDIT02001 / TradeStatus 2) as not successful", () => {
    const n = verifyPayuniPaymentNotify(
      notifyBody(NOTIFY_CARD_FAILED, { outerStatus: "CREDIT02001" }),
      creds,
    );

    expect(n.success).toBe(false);
    expect(n.status).toBe("CREDIT02001");
    expect(n.message).toBe("授權失敗");
    expect(n.tradeStatus).toBe("failed");
    expect(n.paidAt).toBeUndefined();
  });

  it("is not successful when decrypted Status is not SUCCESS regardless of outer Status", () => {
    const payload = NOTIFY_CARD_PAID.replace("Status=SUCCESS", "Status=SOME_ERROR");
    const n = verifyPayuniPaymentNotify(notifyBody(payload, { outerStatus: "SUCCESS" }), creds);

    expect(n.success).toBe(false);
    expect(n.status).toBe("SOME_ERROR");
  });

  it("prefers PaymentDay for paidAt when present", () => {
    const payload = `${NOTIFY_CARD_PAID}&PaymentDay=2026-06-30 12:00:05`;
    expect(verifyPayuniPaymentNotify(notifyBody(payload), creds).paidAt).toBe(
      "2026-06-30 12:00:05",
    );
  });

  it("accepts a JSON-encoded decrypted payload", () => {
    const jsonPayload = JSON.stringify({
      Status: "SUCCESS",
      Message: "Success",
      MerID: MERCHANT,
      MerTradeNo: "ORDER-JSON",
      TradeNo: "UNI999",
      TradeAmt: 350,
      TradeStatus: "1",
      PaymentType: "1",
      AuthType: "5",
      Card6No: "400022",
      Card4No: "5678",
    });
    const n = verifyPayuniPaymentNotify(notifyBody(jsonPayload), creds);
    expect(n.success).toBe(true);
    expect(n.merTradeNo).toBe("ORDER-JSON");
    expect(n.method).toBe("googlepay");
    expect(n.card?.card6No).toBe("400022");
  });

  it("accepts a parsed object, URLSearchParams, array values, or the raw string", () => {
    const body = notifyBody(NOTIFY_CARD_PAID);
    const params = new URLSearchParams(body);
    const asObject = {
      ...Object.fromEntries(params.entries()),
      IgnoredNull: null,
      IgnoredUndef: undefined,
    };
    const asArrays = Object.fromEntries([...params.entries()].map(([k, v]) => [k, [v]]));

    for (const input of [body, params, asObject, asArrays]) {
      expect(verifyPayuniPaymentNotify(input, creds).merTradeNo).toBe("ORDER-123");
    }
  });

  it("is wired to the provider's credentials", () => {
    const n = testProvider().verifyPaymentNotify(notifyBody(NOTIFY_CARD_PAID));
    expect(n.success).toBe(true);
  });
});

describe("PAYUNi notify — rejects what it cannot authenticate", () => {
  it("rejects a HashInfo that does not match (AUTH)", () => {
    const params = new URLSearchParams(notifyBody(NOTIFY_CARD_PAID));
    params.set("HashInfo", "0".repeat(64));
    const err = fail(() => verifyPayuniPaymentNotify(params, creds));
    expect(isPaymentError(err)).toBe(true);
    expect(err.code).toBe("AUTH");
  });

  it("rejects a body without EncryptInfo or HashInfo (AUTH)", () => {
    const params = new URLSearchParams(notifyBody(NOTIFY_CARD_PAID));
    params.delete("HashInfo");
    expect(fail(() => verifyPayuniPaymentNotify(params, creds)).code).toBe("AUTH");
    expect(fail(() => verifyPayuniPaymentNotify("MerID=TESTMER01", creds)).code).toBe("AUTH");
  });

  it("rejects a payload sealed with another key even if HashInfo is recomputed (AUTH)", () => {
    const encryptInfo = payuniEncrypt(NOTIFY_CARD_PAID, "x".repeat(32), IV);
    const body = new URLSearchParams({
      MerID: MERCHANT,
      Version: "2.0",
      EncryptInfo: encryptInfo,
      HashInfo: payuniHashInfo(encryptInfo, KEY, IV),
    });
    expect(fail(() => verifyPayuniPaymentNotify(body, creds)).code).toBe("AUTH");
  });

  it("rejects when decrypted payload omits MerID even if outer MerID is present (VALIDATION)", () => {
    const payload = NOTIFY_CARD_PAID.replace(`MerID=${MERCHANT}&`, "");
    const err = fail(() =>
      verifyPayuniPaymentNotify(notifyBody(payload, { merId: MERCHANT }), creds),
    );
    expect(err.code).toBe("VALIDATION");
  });

  it("rejects a notify for another merchant (VALIDATION)", () => {
    const payload = NOTIFY_CARD_PAID.replace(`MerID=${MERCHANT}`, "MerID=OTHERMER");
    const err = fail(() =>
      verifyPayuniPaymentNotify(notifyBody(payload, { merId: "OTHERMER" }), creds),
    );
    expect(err.code).toBe("VALIDATION");
  });

  it("rejects outer and inner MerID that disagree (VALIDATION)", () => {
    const err = fail(() =>
      verifyPayuniPaymentNotify(notifyBody(NOTIFY_CARD_PAID, { merId: "OTHERMER" }), {
        hashKey: KEY,
        hashIv: IV,
      }),
    );
    expect(err.code).toBe("VALIDATION");
  });

  it("rejects a payload without MerTradeNo, Status, or TradeStatus (VALIDATION)", () => {
    const payload = NOTIFY_CARD_PAID.replace("MerTradeNo=ORDER-123&", "");
    expect(fail(() => verifyPayuniPaymentNotify(notifyBody(payload), creds)).code).toBe(
      "VALIDATION",
    );

    const noStatus = NOTIFY_CARD_PAID.replace("Status=SUCCESS&", "");
    expect(fail(() => verifyPayuniPaymentNotify(notifyBody(noStatus), creds)).code).toBe(
      "VALIDATION",
    );

    const noTradeStatus = NOTIFY_CARD_PAID.replace("TradeStatus=1&", "");
    expect(fail(() => verifyPayuniPaymentNotify(notifyBody(noTradeStatus), creds)).code).toBe(
      "VALIDATION",
    );
  });

  it("rejects missing or invalid-length credentials (AUTH)", () => {
    const err = fail(() =>
      verifyPayuniPaymentNotify(notifyBody(NOTIFY_CARD_PAID), { hashKey: "", hashIv: IV }),
    );
    expect(err.code).toBe("AUTH");

    const badIv = fail(() =>
      verifyPayuniPaymentNotify(notifyBody(NOTIFY_CARD_PAID), {
        hashKey: KEY,
        hashIv: "short-iv-12b",
      }),
    );
    expect(badIv.code).toBe("AUTH");
  });
});

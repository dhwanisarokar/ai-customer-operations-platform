import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SIGNING_KEY,
  WEBHOOK_SECRET,
  resendEvent,
  signedResendWebhook,
  svixSignature,
} from "../../../tests/helpers/resend-mock";
import { assertReplayPolicy, requiredLedgerRetentionDays } from "./replay-policy";
import {
  RESEND_REPLAY,
  RESEND_TIMESTAMP_TOLERANCE_SECONDS,
  decodeSigningSecret,
  verifyResendWebhook,
} from "./resend-webhook";

const verify = (
  request: { headers: Record<string, string>; rawBody: string },
  now?: Date,
  key: Buffer | null = SIGNING_KEY,
) => verifyResendWebhook(key, { ...request, now });
const SEND = "0b0f3d5e-5c1e-4a53-9a39-0a3c2f0f6a11";
const delivered = (over: Record<string, unknown> = {}) =>
  resendEvent("email.delivered", { email_id: "re-msg-1", tags: { send_id: SEND }, ...over });

describe("signing secret", () => {
  it("decodes whsec_<base64> to the HMAC key, and refuses anything else without echoing it", () => {
    expect(decodeSigningSecret(WEBHOOK_SECRET)?.equals(SIGNING_KEY)).toBe(true);
    for (const bad of [
      "",
      "whsec_",
      "whsec_!!!!",
      "plain-secret",
      "whsec_abc",
      `whsec_${Buffer.from("short").toString("base64")}`,
      "WHSEC_AAAA",
    ]) {
      expect(decodeSigningSecret(bad)).toBeNull();
    }
  });
});

describe("the documented Svix scheme", () => {
  it("accepts `${id}.${timestamp}.${body}` signed with the base64-decoded key (independent implementation of the documented algorithm)", () => {
    const request = signedResendWebhook(delivered(), { id: "msg_abc123" });
    // Recomputed here by hand, not through the adapter's helper.
    const expected = createHmac("sha256", Buffer.from(WEBHOOK_SECRET.slice(6), "base64"))
      .update(`msg_abc123.${request.headers["svix-timestamp"]}.${request.rawBody}`)
      .digest("base64");
    expect(request.headers["svix-signature"]).toBe(`v1,${expected}`);
    expect(verify(request)).toMatchObject({
      ok: true,
      kind: "delivery",
      replayKey: "resend:msg_abc123",
    });
  });

  it("accepts any one valid signature in a space-delimited list, and ignores other versions", () => {
    const request = signedResendWebhook(delivered(), { id: "msg_1" });
    const good = request.headers["svix-signature"];
    const wrong = svixSignature("msg_1", request.headers["svix-timestamp"], "tampered");
    expect(
      verify({ ...request, headers: { ...request.headers, "svix-signature": `${wrong} ${good}` } }),
    ).toMatchObject({ ok: true });
    expect(
      verify({
        ...request,
        headers: { ...request.headers, "svix-signature": `v2,${good.slice(3)} ${good}` },
      }),
    ).toMatchObject({ ok: true });
    // A valid signature under an unknown version alone is not a v1 signature.
    expect(
      verify({
        ...request,
        headers: { ...request.headers, "svix-signature": `v2,${good.slice(3)}` },
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("reads header names case-insensitively", () => {
    const request = signedResendWebhook(delivered());
    const upper = Object.fromEntries(
      Object.entries(request.headers).map(([k, v]) => [k.toUpperCase(), v]),
    );
    expect(verify({ ...request, headers: upper })).toMatchObject({ ok: true });
  });

  describe("rejects before any payload is interpreted", () => {
    const base = () => signedResendWebhook(delivered(), { id: "msg_1" });

    it.each(["svix-id", "svix-timestamp", "svix-signature"])(
      "a missing %s is malformed",
      (name) => {
        const request = base();
        const headers = { ...request.headers };
        delete headers[name];
        expect(verify({ ...request, headers })).toEqual({ ok: false, reason: "malformed" });
      },
    );

    it.each([
      ["a non-numeric timestamp", { "svix-timestamp": "yesterday" }],
      ["an id with spaces", { "svix-id": "msg 1" }],
      ["an id with control characters", { "svix-id": "msg\r\n1" }],
      ["an oversized signature header", { "svix-signature": `v1,${"A".repeat(3000)}` }],
    ])("%s is malformed", (_l, patch) => {
      const request = base();
      expect(verify({ ...request, headers: { ...request.headers, ...patch } })).toEqual({
        ok: false,
        reason: "malformed",
      });
    });

    it.each([
      [
        "a wrong signature",
        (r: ReturnType<typeof base>) => ({
          ...r.headers,
          "svix-signature": `v1,${Buffer.alloc(32, 1).toString("base64")}`,
        }),
      ],
      [
        "a truncated signature",
        (r: ReturnType<typeof base>) => ({
          ...r.headers,
          "svix-signature": r.headers["svix-signature"].slice(0, 20),
        }),
      ],
      [
        "a signature that is not base64",
        (r: ReturnType<typeof base>) => ({ ...r.headers, "svix-signature": "v1,!!!not-base64!!!" }),
      ],
      [
        "no version prefix",
        (r: ReturnType<typeof base>) => ({
          ...r.headers,
          "svix-signature": r.headers["svix-signature"].slice(3),
        }),
      ],
      [
        "an empty signature",
        (r: ReturnType<typeof base>) => ({ ...r.headers, "svix-signature": "v1," }),
      ],
      [
        "another id than the one signed",
        (r: ReturnType<typeof base>) => ({ ...r.headers, "svix-id": "msg_other" }),
      ],
      [
        "another timestamp than the one signed",
        (r: ReturnType<typeof base>) => ({
          ...r.headers,
          "svix-timestamp": String(Number(r.headers["svix-timestamp"]) + 1),
        }),
      ],
    ])("%s is a bad signature", (_l, headersOf) => {
      const request = base();
      expect(verify({ ...request, headers: headersOf(request) })).toEqual({
        ok: false,
        reason: "bad_signature",
      });
    });

    it("a body changed after signing (even by one byte, or re-serialized) is a bad signature: the RAW bytes are covered", () => {
      const request = base();
      expect(
        verify({ ...request, rawBody: request.rawBody.replace("re-msg-1", "re-msg-2") }),
      ).toEqual({ ok: false, reason: "bad_signature" });
      const reserialized = JSON.stringify(JSON.parse(request.rawBody), null, 2);
      expect(verify({ ...request, rawBody: reserialized })).toEqual({
        ok: false,
        reason: "bad_signature",
      });
    });

    it("a signature made with another secret is a bad signature", () => {
      const other = signedResendWebhook(delivered(), { key: Buffer.alloc(24, 7) });
      expect(verify(other)).toEqual({ ok: false, reason: "bad_signature" });
    });

    it("with no signing secret configured nothing can be verified: refused like a wrong signature (fail closed)", () => {
      expect(verify(base(), undefined, null)).toEqual({ ok: false, reason: "bad_signature" });
    });

    it("never throws on garbage", () => {
      expect(() =>
        verifyResendWebhook(SIGNING_KEY, { headers: { a: "b" }, rawBody: "\u0000{{{" }),
      ).not.toThrow();
      expect(verify({ headers: {}, rawBody: "" })).toMatchObject({ ok: false });
    });
  });

  describe("freshness", () => {
    it("accepts within the tolerance and refuses outside it, in both directions", () => {
      const at = new Date("2026-10-14T12:00:00Z");
      const request = signedResendWebhook(delivered(), { at });
      const t = RESEND_TIMESTAMP_TOLERANCE_SECONDS * 1000;
      expect(verify(request, new Date(at.getTime() + t))).toMatchObject({ ok: true });
      expect(verify(request, new Date(at.getTime() + t + 2000))).toEqual({
        ok: false,
        reason: "stale",
      });
      expect(verify(request, new Date(at.getTime() - t - 2000))).toEqual({
        ok: false,
        reason: "stale",
      });
    });

    it("the signature is checked BEFORE freshness: a forged old request is a bad signature, not 'stale'", () => {
      const old = signedResendWebhook(delivered(), {
        at: new Date(Date.now() - 3600_000),
        key: Buffer.alloc(24, 9),
      });
      expect(verify(old)).toEqual({ ok: false, reason: "bad_signature" });
    });
  });

  describe("replay policy", () => {
    it("is internally consistent and its ledger retention fits the platform's", () => {
      expect(() => assertReplayPolicy(RESEND_REPLAY)).not.toThrow();
      expect(RESEND_REPLAY.retryHorizonSeconds).toBe(27 * 3600 + 35 * 60 + 5); // the documented Svix schedule
      expect(requiredLedgerRetentionDays(RESEND_REPLAY)).toBeLessThanOrEqual(30);
    });

    it("the replay key is the svix-id (stable across retries), namespaced, bounded, free of whitespace", () => {
      const a = signedResendWebhook(delivered(), { id: "msg_same" });
      const b = signedResendWebhook(delivered(), {
        id: "msg_same",
        at: new Date(Date.now() + 1000),
      });
      const c = signedResendWebhook(delivered(), { id: "msg_other" });
      const key = (r: typeof a) => {
        const v = verify(r);
        return v.ok ? v.replayKey : null;
      };
      expect(key(a)).toBe("resend:msg_same");
      expect(key(b)).toBe(key(a));
      expect(key(c)).not.toBe(key(a));
      expect(key(a)).not.toMatch(new RegExp("[\\s\\u0000-\\u001f\\u007f]"));
    });
  });
});

describe("event mapping (explicit table, nothing inferred)", () => {
  const map = (
    type: string,
    data: Record<string, unknown> = { email_id: "re-msg-1" },
    extra = {},
  ) => verify(signedResendWebhook(resendEvent(type, data), { id: "msg_1", ...extra }));

  it.each([
    ["email.sent", "accepted"],
    ["email.delivered", "delivered"],
    ["email.complained", "complained"],
    ["email.failed", "rejected"],
  ])(
    "%s -> %s, carrying the event id, the provider message id and the provider's timestamp",
    (type, receipt) => {
      const at = "2026-10-14T11:59:30.000Z";
      const result = verify(
        signedResendWebhook(resendEvent(type, { email_id: "re-msg-1" }, at), { id: "msg_9" }),
      );
      expect(result).toMatchObject({
        ok: true,
        kind: "delivery",
        event: {
          eventId: "resend:msg_9",
          providerMessageId: "re-msg-1",
          type: receipt,
          code: null,
          sendId: null,
          occurredAt: new Date(at),
        },
      });
    },
  );

  it("email.suppressed -> rejected with the code `suppressed` (Resend refused to send; no platform suppression is created from it)", () => {
    expect(map("email.suppressed")).toMatchObject({
      kind: "delivery",
      event: { type: "rejected", code: "suppressed" },
    });
  });

  describe("email.bounced: only a PERMANENT bounce is a bounce", () => {
    const bounced = (bounce: unknown) => map("email.bounced", { email_id: "re-msg-1", bounce });
    it("Permanent -> bounced, with the sub type as a machine code", () => {
      expect(
        bounced({ type: "Permanent", subType: "MessageRejected", message: "provider text" }),
      ).toMatchObject({
        kind: "delivery",
        event: { type: "bounced", code: "message_rejected" },
      });
      expect(bounced({ type: "Permanent", subType: "Suppressed" })).toMatchObject({
        event: { code: "suppressed" },
      });
    });
    it("a sub type that is not a plain word gives no code, never provider text", () => {
      const result = bounced({ type: "Permanent", subType: "x".repeat(200) });
      expect(result).toMatchObject({ kind: "delivery", event: { type: "bounced", code: null } });
      expect(JSON.stringify(result)).not.toContain("provider text");
    });
    it.each([["Temporary"], ["Transient"], ["Undetermined"], ["permanent"], [undefined], [42]])(
      "type %j is NOT a receipt (a temporary or unstated bounce can never suppress an address)",
      (type) => {
        expect(bounced({ type })).toMatchObject({ ok: true, kind: "ignored" });
      },
    );
    it("no bounce object at all is ignored", () => {
      expect(map("email.bounced")).toMatchObject({ kind: "ignored" });
      expect(bounced("Permanent")).toMatchObject({ kind: "ignored" });
    });
  });

  it.each([
    "email.delivery_delayed",
    "email.opened",
    "email.clicked",
    "email.scheduled",
    "domain.created",
    "contact.updated",
    "suppression.added",
    "inbox.email.received",
    "something.new",
  ])("%s is verified and IGNORED (acknowledged, no state)", (type) => {
    expect(map(type, {})).toEqual({ ok: true, kind: "ignored", replayKey: "resend:msg_1" });
  });

  describe("email.received: an INBOUND notification that is only a pointer", () => {
    it("is verified and returns the email id as the reference to fetch; nothing else in the payload is read", () => {
      const result = map("email.received", {
        email_id: "rcv-7",
        from: "attacker@evil.test",
        to: ["help-b@mail.platform.test"],
        received_for: ["help-b@mail.platform.test"],
        organizationId: "org-evil",
        subject: "ignored",
      });
      expect(result).toEqual({
        ok: true,
        kind: "inbound",
        providerRef: "rcv-7",
        replayKey: "resend:msg_1",
      });
    });

    it("without a usable email id it is malformed", () => {
      for (const data of [
        {},
        { email_id: "" },
        { email_id: 3 },
        { email_id: "a b" },
        { email_id: "../x" },
      ]) {
        expect(map("email.received", data)).toEqual({ ok: false, reason: "malformed" });
      }
    });

    it("is refused like every request when unsigned, forged, tampered or stale", () => {
      const request = signedResendWebhook(resendEvent("email.received", { email_id: "rcv-7" }), {
        id: "msg_1",
      });
      expect(verify({ ...request, headers: {} })).toEqual({ ok: false, reason: "malformed" });
      expect(
        verify({ ...request, headers: { ...request.headers, "svix-signature": "v1,AAAA" } }),
      ).toEqual({ ok: false, reason: "bad_signature" });
      expect(verify({ ...request, rawBody: request.rawBody.replace("rcv-7", "rcv-8") })).toEqual({
        ok: false,
        reason: "bad_signature",
      });
      expect(verify(request, new Date(Date.now() + 3600_000))).toEqual({
        ok: false,
        reason: "stale",
      });
      expect(verify(request, undefined, null)).toEqual({ ok: false, reason: "bad_signature" });
    });

    it("the replay key is the svix-id (stable across Svix retries), exactly like the outbound events", () => {
      const a = signedResendWebhook(resendEvent("email.received", { email_id: "rcv-7" }), {
        id: "msg_same",
      });
      const b = signedResendWebhook(resendEvent("email.received", { email_id: "rcv-7" }), {
        id: "msg_same",
        at: new Date(Date.now() + 1000),
      });
      const key = (r: typeof a) => {
        const v = verify(r);
        return v.ok ? v.replayKey : null;
      };
      expect(key(a)).toBe("resend:msg_same");
      expect(key(b)).toBe(key(a));
    });
  });

  it("an event we map without a usable email id is malformed (not ignored: it points at a contract change)", () => {
    for (const data of [
      {},
      { email_id: "" },
      { email_id: 5 },
      { email_id: "a b" },
      { email_id: "x".repeat(300) },
    ]) {
      expect(map("email.delivered", data)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("the send id comes only from our own tag, and only when it is a UUID", () => {
    const withTags = (tags: unknown) =>
      verify(
        signedResendWebhook(resendEvent("email.delivered", { email_id: "re-1", tags }), {
          id: "m1",
        }),
      );
    expect(withTags({ send_id: SEND })).toMatchObject({ event: { sendId: SEND } });
    expect(withTags({ send_id: SEND.toUpperCase() })).toMatchObject({ event: { sendId: SEND } });
    for (const tags of [
      { send_id: "not-a-uuid" },
      { other: SEND },
      [SEND],
      "x",
      null,
      { send_id: 7 },
    ]) {
      expect(withTags(tags)).toMatchObject({ event: { sendId: null } });
    }
  });

  it("an organization, recipient or send field in the payload is never part of the receipt", () => {
    const result = map("email.delivered", {
      email_id: "re-1",
      organizationId: "org-evil",
      organization_id: "org-evil",
      to: ["victim@x.test"],
    });
    expect(result.ok && result.kind === "delivery" && Object.keys(result.event).sort()).toEqual([
      "code",
      "eventId",
      "occurredAt",
      "providerMessageId",
      "sendId",
      "type",
    ]);
  });

  it("a payload that is not JSON, or has no data object, is malformed (after the signature passed)", () => {
    const make = (rawBody: string) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      return {
        headers: {
          "svix-id": "msg_1",
          "svix-timestamp": timestamp,
          "svix-signature": svixSignature("msg_1", timestamp, rawBody),
        },
        rawBody,
      };
    };
    for (const body of [
      "not json",
      "[]",
      "{}",
      JSON.stringify({ type: "email.delivered" }),
      JSON.stringify({ type: "email.delivered", data: "x" }),
    ]) {
      expect(verify(make(body))).toEqual({ ok: false, reason: "malformed" });
    }
  });
});

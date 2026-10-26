import { describe, expect, it } from "vitest";
import { classifyInbound, hasNullReversePath, headerToken } from "./inbound-classification";
import { inboundSignalsSchema, type InboundSignals } from "./provider";

const signals = (over: Partial<InboundSignals> = {}): InboundSignals =>
  inboundSignalsSchema.parse(over);
const classify = (over: Partial<InboundSignals> | undefined, from = "eve@customer.test") =>
  classifyInbound({
    from,
    adapterAutomated: false,
    signals: over === undefined ? undefined : signals(over),
  });

describe("headerToken: header values are normalized defensively", () => {
  it.each([
    ["auto-replied", "auto-replied"],
    ["  AUTO-Replied  ", "auto-replied"],
    ["auto-generated; owner=someone@example.test", "auto-generated"],
    ["auto-replied (out of office)", "auto-replied"],
    ["No", "no"],
    ["bulk", "bulk"],
  ])("%j is the token %j", (raw, token) => {
    expect(headerToken(raw)).toEqual({ ok: true, token });
  });

  it.each([
    [""],
    ["   "],
    ["(only a comment)"],
    ["auto replied now"],
    ["auto-replied\r\nX-Injected: 1"],
    ["\u0000bulk"],
    ["!!!"],
    ["x".repeat(201)],
  ])("%j is malformed", (raw) => {
    expect(headerToken(raw)).toEqual({ ok: false });
  });

  it("anything that is not a string is malformed", () => {
    expect(headerToken(undefined)).toEqual({ ok: false });
    expect(headerToken(42)).toEqual({ ok: false });
    expect(headerToken(null)).toEqual({ ok: false });
  });
});

describe("hasNullReversePath", () => {
  it("only an EMPTY envelope sender is the null reverse path; absent is unknown", () => {
    expect(hasNullReversePath("")).toBe(true);
    expect(hasNullReversePath("<>")).toBe(true);
    expect(hasNullReversePath("  <> ")).toBe(true);
    expect(hasNullReversePath(null)).toBe(false);
    expect(hasNullReversePath(undefined)).toBe(false);
    expect(hasNullReversePath("eve@customer.test")).toBe(false);
  });
});

describe("classifyInbound", () => {
  it("ordinary mail stays ordinary, with or without any signals", () => {
    expect(classify(undefined)).toMatchObject({ kind: "ordinary" });
    expect(classify({})).toMatchObject({ kind: "ordinary" });
    expect(
      classify({
        autoSubmitted: ["no"],
        envelopeFrom: "eve@customer.test",
        precedence: ["first-class"],
      }),
    ).toMatchObject({ kind: "ordinary" });
  });

  it("a missing header or a missing envelope sender is unknown, not a verdict either way", () => {
    expect(classify({ envelopeFrom: null })).toMatchObject({ kind: "ordinary" });
    // ...and nothing here says "human": the adapter's own flag still wins.
    expect(
      classifyInbound({ from: "eve@customer.test", adapterAutomated: true, signals: signals() }),
    ).toMatchObject({ kind: "automated", reasons: ["adapter_flag"] });
  });

  describe("Auto-Submitted", () => {
    it.each([
      "auto-replied",
      "auto-generated",
      "auto-notified",
      "AUTO-REPLIED",
      "auto-replied (vacation)",
    ])("%s is automated", (value) => {
      expect(classify({ autoSubmitted: [value] })).toMatchObject({
        kind: "automated",
        reasons: ["auto_submitted"],
      });
    });

    it("`no` is not automated", () => {
      expect(classify({ autoSubmitted: ["no"] })).toMatchObject({ kind: "ordinary" });
    });

    it("conflicting repeated headers: any machine value wins over `no`", () => {
      expect(classify({ autoSubmitted: ["no", "auto-replied"] })).toMatchObject({
        kind: "automated",
      });
      expect(classify({ autoSubmitted: ["auto-generated", "no"] })).toMatchObject({
        kind: "automated",
      });
    });

    it("malformed values prove nothing: counted, never interpreted", () => {
      expect(classify({ autoSubmitted: ["", "!!!", "x y z"] })).toEqual({
        kind: "ordinary",
        malformedSignals: 3,
      });
      // A malformed value does not cancel a valid machine value either.
      expect(classify({ autoSubmitted: ["???", "auto-replied"] })).toMatchObject({
        kind: "automated",
        malformedSignals: 1,
      });
    });
  });

  describe("Precedence", () => {
    it.each(["bulk", "junk", "BULK", "junk (spam)", "auto_reply"])("%s is automated", (value) => {
      expect(classify({ precedence: [value] })).toMatchObject({
        kind: "automated",
        reasons: ["precedence"],
      });
    });

    it("`list` is mailing-list traffic: automated, and never a bounce", () => {
      const result = classify({ precedence: ["list"] });
      expect(result).toMatchObject({ kind: "automated", reasons: ["mailing_list"] });
    });

    it("an unrelated value (first-class, special-delivery) is nothing", () => {
      expect(classify({ precedence: ["first-class"] })).toMatchObject({ kind: "ordinary" });
    });

    it("repeated values: one bulk among others is enough", () => {
      expect(classify({ precedence: ["first-class", "bulk"] })).toMatchObject({
        kind: "automated",
      });
    });
  });

  describe("mailing lists are not bounce notices", () => {
    it.each([
      [{ listHeaders: true }],
      [{ precedence: ["list"] }],
      [{ listHeaders: true, precedence: ["list", "bulk"] }],
    ])("%j", (over) => {
      const result = classify(over);
      expect(result.kind).toBe("automated");
      expect(result.kind).not.toBe("suspected_bounce");
    });
  });

  describe("failure notices", () => {
    it.each([
      "mailer-daemon@mail.example.test",
      "postmaster@mail.example.test",
      "MAILER-DAEMON@x.test",
    ])("a mail-system sender (%s) is a suspected bounce", (from) => {
      expect(classify({}, from.toLowerCase())).toMatchObject({
        kind: "suspected_bounce",
        reasons: ["system_sender"],
      });
    });

    it("a delivery-status report is a suspected bounce even from an ordinary-looking sender", () => {
      expect(classify({ reportType: "delivery-status" })).toMatchObject({
        kind: "suspected_bounce",
        reasons: ["delivery_status_report"],
      });
      expect(classify({ reportType: " Delivery-Status; boundary=x " })).toMatchObject({
        kind: "suspected_bounce",
      });
    });

    it("another report type (a read receipt) is automated but not a bounce", () => {
      expect(classify({ reportType: "disposition-notification" })).toMatchObject({
        kind: "automated",
        reasons: ["report"],
      });
    });

    it("a null reverse path alone is automated (auto-replies use it too), not a bounce", () => {
      expect(classify({ envelopeFrom: "" })).toMatchObject({
        kind: "automated",
        reasons: ["null_return_path"],
      });
      expect(classify({ envelopeFrom: "<>" })).toMatchObject({ kind: "automated" });
    });

    it("a bounce keeps every other reason it carries", () => {
      expect(
        classify({
          envelopeFrom: "",
          autoSubmitted: ["auto-replied"],
          reportType: "delivery-status",
        }),
      ).toMatchObject({
        kind: "suspected_bounce",
        reasons: ["delivery_status_report", "auto_submitted", "null_return_path"],
      });
    });

    it("a malformed report type is counted and ignored", () => {
      expect(classify({ reportType: "???" })).toEqual({ kind: "ordinary", malformedSignals: 1 });
    });

    it("the display name is never consulted (the function does not even receive it)", () => {
      expect(classifyInbound.length).toBe(1);
      expect(classify({}, "mailer-daemon-fan@customer.test")).toMatchObject({ kind: "ordinary" });
    });
  });
});

describe("inboundSignalsSchema", () => {
  it("fills safe defaults and refuses unknown keys and oversized values", () => {
    expect(inboundSignalsSchema.parse({})).toEqual({
      autoSubmitted: [],
      precedence: [],
      listHeaders: false,
      envelopeFrom: null,
      reportType: null,
    });
    expect(inboundSignalsSchema.safeParse({ organizationId: "x" }).success).toBe(false);
    expect(inboundSignalsSchema.safeParse({ autoSubmitted: ["x".repeat(201)] }).success).toBe(
      false,
    );
    expect(
      inboundSignalsSchema.safeParse({ precedence: Array.from({ length: 21 }, () => "bulk") })
        .success,
    ).toBe(false);
  });
});

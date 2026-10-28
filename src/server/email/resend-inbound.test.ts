import { describe, expect, it } from "vitest";
import { classifyInbound } from "./inbound-classification";
import { evaluateSenderAuth } from "./sender-auth";
import {
  MAX_HTML_CHARS,
  bareAddress,
  extractProviderVerdicts,
  extractSenderAuth,
  extractSignals,
  htmlToText,
  normalizeReceivedEmail,
} from "./resend-inbound";
import { normalizedInboundEmailSchema } from "./provider";

const base = (over: Record<string, unknown> = {}) => ({
  id: "rcv-1",
  from: "eve@customer.test",
  to: ["help-a@mail.platform.test"],
  cc: [],
  received_for: ["help-a@mail.platform.test"],
  subject: "Help with my order",
  text: "My order has not arrived.",
  created_at: "2026-10-14T12:00:00.000Z",
  attachments: [],
  ...over,
});
const ok = (over: Record<string, unknown> = {}) => {
  const result = normalizeReceivedEmail(base(over), "rcv-1");
  if (result === null || "permanent" in result) {
    throw new Error(`expected a message, got ${JSON.stringify(result)}`);
  }
  return result;
};

describe("normalizeReceivedEmail: the documented response -> the platform's shape", () => {
  it("maps the documented fields and satisfies the platform's own bounded schema", () => {
    const email = ok({
      headers: {
        from: "Eve Example <eve@customer.test>",
        "in-reply-to": "<out-1@mail.platform.test>",
        references: "<root@customer.test> <out-1@mail.platform.test>",
        "return-path": "eve@customer.test",
      },
      message_id: "<m1@customer.test>",
      cc: ["Boss <boss@customer.test>"],
    });
    expect(email).toMatchObject({
      providerMessageId: "resend:rcv-1",
      messageId: "<m1@customer.test>",
      inReplyTo: "<out-1@mail.platform.test>",
      references: ["<root@customer.test>", "<out-1@mail.platform.test>"],
      from: "eve@customer.test",
      fromName: "Eve Example",
      deliveredTo: ["help-a@mail.platform.test"],
      to: ["help-a@mail.platform.test"],
      cc: ["boss@customer.test"],
      subject: "Help with my order",
      text: "My order has not arrived.",
      receivedAt: new Date("2026-10-14T12:00:00.000Z"),
      automated: false,
    });
    expect(normalizedInboundEmailSchema.safeParse(email).success).toBe(true);
  });

  describe("routing authority is `received_for` and nothing else", () => {
    it("To, Cc and Bcc never route: they are display metadata", () => {
      const email = ok({
        to: ["help-b@mail.platform.test"],
        cc: ["help-c@mail.platform.test"],
        bcc: ["help-d@mail.platform.test"],
      });
      expect(email.deliveredTo).toEqual(["help-a@mail.platform.test"]);
      expect(email.to).toEqual(["help-b@mail.platform.test"]);
    });

    it("a message with no `received_for` is unroutable: never guessed from To", () => {
      for (const received_for of [[], undefined, null, ["not an address"], [""]]) {
        expect(normalizeReceivedEmail(base({ received_for }), "rcv-1")).toEqual({
          permanent: "unroutable",
        });
      }
    });

    it("several `received_for` addresses are all reported (the platform resolves each, at most 5 organizations)", () => {
      expect(
        ok({
          received_for: [
            "help-a@mail.platform.test",
            "help-b@mail.platform.test",
            "HELP-A@mail.platform.test",
          ],
        }).deliveredTo,
      ).toEqual(["help-a@mail.platform.test", "help-b@mail.platform.test"]);
    });

    it("an organization, tenant or routing field anywhere in the response is ignored", () => {
      const email = ok({
        organizationId: "org-evil",
        organization_id: "org-evil",
        metadata: { org: "evil" },
        headers: { "x-organization-id": "org-evil" },
      });
      expect(JSON.stringify(email)).not.toContain("org-evil");
    });

    it("plus-addressing is not interpreted: the address is reported exactly as Resend gives it", () => {
      expect(ok({ received_for: ["help-a+tag@mail.platform.test"] }).deliveredTo).toEqual([
        "help-a+tag@mail.platform.test",
      ]);
    });

    it("To falls back to the routed recipient only to satisfy the schema when it names nobody usable", () => {
      expect(ok({ to: [] }).to).toEqual(["help-a@mail.platform.test"]);
      expect(ok({ to: ["junk"] }).to).toEqual(["help-a@mail.platform.test"]);
    });
  });

  describe("the sender", () => {
    it.each([
      ["a bare address", "Eve@Customer.TEST", "eve@customer.test"],
      ["Name <address>", '"Eve, E." <eve@customer.test>', "eve@customer.test"],
    ])("%s is normalized", (_l, from, expected) => {
      expect(ok({ from }).from).toBe(expected);
    });

    it.each([
      "",
      "not an address",
      "a@b@c.test",
      "x".repeat(2000),
      "eve@customer.test, other@customer.test",
    ])("an unusable From (%j) is a permanent refusal", (from) => {
      expect(normalizeReceivedEmail(base({ from }), "rcv-1")).toEqual({ permanent: "malformed" });
    });

    it("the display name is only taken from the From HEADER, bounded, and may be absent", () => {
      expect(ok({ headers: { from: '"A B" <eve@customer.test>' } }).fromName).toBe("A B");
      expect(ok({ headers: { from: "eve@customer.test" } }).fromName).toBeNull();
      expect(
        ok({ headers: { from: `${"N".repeat(500)} <eve@customer.test>` } }).fromName,
      ).toHaveLength(200);
      expect(ok({}).fromName).toBeNull();
    });
  });

  describe("sender authentication is ALWAYS none: verdicts without domains are never mapped", () => {
    it.each([
      [{ spf: "pass", dkim: "pass", dmarc: "pass" }],
      [{ spf: "pass", dkim: "fail", dmarc: "pass" }],
      [{ spf: "fail", dkim: "fail", dmarc: "fail" }],
      [null],
      [undefined],
    ])("authentication %j", (authentication) => {
      const email = ok({ authentication });
      expect(email.senderAuth).toEqual({ spf: { result: "none", domain: null }, dkim: [] });
      expect(extractSenderAuth()).toEqual(email.senderAuth);
      // ...so the platform never treats the message as authenticated, however the provider's verdicts read.
      expect(evaluateSenderAuth("eve@customer.test", email.senderAuth).authenticated).toBe(false);
    });
  });

  describe("the provider verdicts are kept as INFORMATION for the reviewer (closed set), never as evidence", () => {
    it.each(["pass", "fail", "gray", "processing_failed", "unknown"])(
      "the documented verdict %s is preserved for each of spf, dkim and dmarc, and decides nothing",
      (verdict) => {
        const email = ok({ authentication: { spf: verdict, dkim: verdict, dmarc: verdict } });
        expect(email.authVerdicts).toEqual({ spf: verdict, dkim: verdict, dmarc: verdict });
        expect(evaluateSenderAuth("eve@customer.test", email.senderAuth).authenticated).toBe(false);
      },
    );

    it("a missing object or entry is absent (not a failure); a value outside the documented set is unrecognized", () => {
      const absent = { spf: "absent", dkim: "absent", dmarc: "absent" };
      expect(ok({}).authVerdicts).toEqual(absent);
      expect(ok({ authentication: null }).authVerdicts).toEqual(absent);
      expect(ok({ authentication: { spf: "pass" } }).authVerdicts).toEqual({
        spf: "pass",
        dkim: "absent",
        dmarc: "absent",
      });
      expect(
        ok({ authentication: { spf: "PASS", dkim: 1, dmarc: { x: 1 } } }).authVerdicts,
      ).toEqual({ spf: "unrecognized", dkim: "unrecognized", dmarc: "unrecognized" });
    });

    it("hostile shapes are tolerated: strings, arrays, huge or injected values never reach the stored set", () => {
      for (const authentication of [
        "pass",
        ["pass"],
        42,
        { spf: "x".repeat(100_000), dkim: "<script>", dmarc: "pass; domain=evil.test" },
      ]) {
        for (const value of Object.values(extractProviderVerdicts(authentication))) {
          expect(["absent", "unrecognized"]).toContain(value);
        }
      }
    });

    it("the words absent and unrecognized sent by the provider are not accepted as verdicts", () => {
      expect(
        extractProviderVerdicts({ spf: "absent", dkim: "unrecognized", dmarc: "pass" }),
      ).toEqual({ spf: "unrecognized", dkim: "unrecognized", dmarc: "pass" });
    });

    it("an Authentication-Results header written by the sender is never read: headers carry no evidence", () => {
      const email = ok({
        headers: {
          "authentication-results":
            "mx.example.com; spf=pass smtp.mailfrom=customer.test; dkim=pass header.d=customer.test; dmarc=pass",
        },
      });
      expect(email.senderAuth).toEqual({ spf: { result: "none", domain: null }, dkim: [] });
      expect(email.authVerdicts).toEqual({ spf: "absent", dkim: "absent", dmarc: "absent" });
    });
  });

  describe("body", () => {
    it("prefers text; falls back to HTML reduced to plain text; neither gives an empty body", () => {
      expect(ok({ text: "plain", html: "<p>html</p>" }).text).toBe("plain");
      expect(ok({ text: "", html: "<p>Hello</p><p>World</p>" }).text).toBe("Hello\n\nWorld");
      expect(ok({ text: null, html: null }).text).toBe("");
    });

    it("is bounded and control characters are neutralized", () => {
      expect(ok({ text: "x".repeat(300_000) }).text).toHaveLength(100_000);
      expect(ok({ subject: "s".repeat(2000) }).subject).toHaveLength(500);
      const clean = ok({ subject: "a\u0000b\r\nBcc: x", text: "t\u0007t" });
      expect(clean.subject).not.toMatch(/[\u0000-\u001f]/);
      expect(clean.text).not.toMatch(/\u0007/);
    });
  });

  describe("threading ids are extracted as RFC ids and validated later by the platform, inside the organization", () => {
    it("takes the first In-Reply-To id and the References ids (deduplicated, bounded); junk is dropped", () => {
      const email = ok({
        headers: {
          "in-reply-to": "garbage <a@x.test> <b@x.test>",
          references: ["<r1@x.test> <r1@x.test>", "<r2@x.test>", "not an id"],
        },
      });
      expect(email.inReplyTo).toBe("<a@x.test>");
      expect(email.references).toEqual(["<r1@x.test>", "<r2@x.test>"]);
      const many = ok({
        headers: { references: Array.from({ length: 200 }, (_, i) => `<r${i}@x.test>`).join(" ") },
      });
      expect(many.references).toHaveLength(50);
      expect(ok({ headers: { "in-reply-to": "no ids here" } }).inReplyTo).toBeNull();
      expect(ok({}).inReplyTo).toBeNull();
    });

    it("message_id may come bracketed or bare; anything else is dropped", () => {
      expect(ok({ message_id: "<m@x.test>" }).messageId).toBe("<m@x.test>");
      expect(ok({ message_id: "m@x.test" }).messageId).toBe("<m@x.test>");
      expect(ok({ message_id: "has spaces <and junk" }).messageId).toBeNull();
      expect(ok({ message_id: null }).messageId).toBeNull();
    });
  });

  describe("headers of any shape never break it (the repeated-header shape is not documented)", () => {
    it.each([
      [{ "auto-submitted": "auto-replied" }],
      [{ "Auto-Submitted": ["auto-replied", "no"] }],
      [{ "auto-submitted": 5 }],
      [{ "auto-submitted": null }],
      [{ "auto-submitted": { nested: "x" } }],
      [{ [`${"x".repeat(1000)}`]: "y" }],
      [[]],
      ["a string"],
    ])("headers %j", (headers) => {
      const result = normalizeReceivedEmail(base({ headers }), "rcv-1");
      // A non-object `headers` is a malformed response; every object shape is tolerated.
      if (Array.isArray(headers) || typeof headers === "string")
        expect(result).toEqual({ permanent: "malformed" });
      else expect(normalizedInboundEmailSchema.safeParse(result).success).toBe(true);
    });
  });

  describe("automation signals (only ever make a message LESS likely to become a conversation)", () => {
    it("extracts the raw values the platform's classifier interprets, case-insensitively", () => {
      expect(
        extractSignals({
          "Auto-Submitted": "auto-replied",
          precedence: ["bulk"],
          "List-Id": "<list.x.test>",
          "return-path": "",
          "content-type": 'multipart/report; report-type=delivery-status; boundary="b"',
        }),
      ).toEqual({
        autoSubmitted: ["auto-replied"],
        precedence: ["bulk"],
        listHeaders: true,
        envelopeFrom: "",
        reportType: "delivery-status",
      });
    });

    it("no headers at all is `undefined` (unknown), not an empty verdict; an absent Return-Path is null (unknown), not a null path", () => {
      expect(extractSignals(undefined)).toBeUndefined();
      expect(extractSignals({})).toMatchObject({
        envelopeFrom: null,
        reportType: null,
        listHeaders: false,
      });
    });

    it("feeds the platform's own classification: auto-replies, bulk mail, lists and failure reports are not ordinary mail", () => {
      const classify = (headers: Record<string, unknown>) =>
        classifyInbound({
          from: "eve@customer.test",
          adapterAutomated: false,
          signals: ok({ headers }).signals,
        }).kind;
      expect(classify({})).toBe("ordinary");
      expect(classify({ "auto-submitted": "auto-replied" })).toBe("automated");
      expect(classify({ precedence: "bulk" })).toBe("automated");
      expect(classify({ "list-id": "<l.x.test>" })).toBe("automated");
      expect(classify({ "return-path": "<>" })).toBe("automated");
      expect(classify({ "content-type": "multipart/report; report-type=delivery-status" })).toBe(
        "suspected_bounce",
      );
    });

    it("values are bounded", () => {
      const signals = extractSignals({
        "auto-submitted": Array.from({ length: 50 }, () => "x".repeat(500)),
      });
      expect(signals?.autoSubmitted).toHaveLength(20);
      expect(signals?.autoSubmitted.every((v) => v.length <= 200)).toBe(true);
    });
  });

  describe("attachments are metadata only", () => {
    it("keeps name, type and size, bounded and cleaned; never a URL or content", () => {
      const email = ok({
        attachments: [
          {
            id: "a1",
            filename: "report.pdf",
            content_type: "application/pdf",
            size: 1234,
            download_url: "https://evil.test/a",
            content_id: "x",
          },
          { filename: `${"n".repeat(400)}\n.exe`, content_type: "x".repeat(400), size: -5 },
          { filename: null, content_type: null, size: null },
          { id: "b" },
        ],
      });
      expect(email.attachments).toHaveLength(4);
      expect(email.attachments[0]).toEqual({
        filename: "report.pdf",
        contentType: "application/pdf",
        size: 1234,
      });
      expect(email.attachments[1].filename).toHaveLength(255);
      expect(email.attachments[1].contentType).toHaveLength(200);
      expect(email.attachments[1].size).toBe(0);
      expect(JSON.stringify(email)).not.toContain("evil.test");
      expect(
        ok({ attachments: Array.from({ length: 80 }, () => ({ filename: "f" })) }).attachments,
      ).toHaveLength(50);
    });
  });

  describe("a response that is not what was asked for is never believed", () => {
    it.each([
      ["another id", base({ id: "someone-else" })],
      ["no id", { ...base(), id: undefined }],
      ["no created_at", { ...base(), created_at: undefined }],
      ["a date that is not a date", base({ created_at: "not a date" })],
      ["text of the wrong type", base({ text: 42 })],
      ["not an object", "x"],
      ["null", null],
      ["an array", []],
    ])("%s", (_l, raw) => {
      expect(normalizeReceivedEmail(raw, "rcv-1")).toEqual({ permanent: "malformed" });
    });
  });
});

describe("bareAddress", () => {
  it("accepts one plain address, with or without a name; rejects lists, odd forms and oversize", () => {
    expect(bareAddress("a@b.test")).toBe("a@b.test");
    expect(bareAddress("Name <A@B.test>")).toBe("a@b.test");
    for (const bad of [
      42,
      null,
      "",
      "a@b",
      "<>",
      "a@b.test, c@d.test",
      "x".repeat(2000),
      "Name <a@b.test> trailing",
    ]) {
      expect(bareAddress(bad)).toBeNull();
    }
  });
});

describe("htmlToText: plain text, in linear time, never a sanitizer", () => {
  it.each([
    ["<p>Hello</p><p>World</p>", "Hello\nWorld"],
    ["Hello<br>World", "Hello\nWorld"],
    ["<b>bold</b> and <i>italic</i>", "bold and italic"],
    ["a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x41;&nbsp;z", `a & b <c> "d" 'e' A z`],
    ["<script>alert(1)</script>safe", "safe"],
    ["<style>p{color:red}</style>text", "text"],
    ["<SCRIPT>evil()</SCRIPT>ok", "ok"],
    ["<head><title>t</title></head><body>body</body>", "body"],
    ["x<!-- hidden -->y", "xy"],
    ["<img src=x onerror=alert(1)>text", "text"],
    ['<a href="https://evil.test">link text</a>', "link text"],
    ["&unknown; &#0; &#xD800; &#99999999;", "&unknown; &#99999999;"],
  ])("%j -> %j", (html, text) => {
    expect(htmlToText(html).replace(/\s+/g, " ").trim()).toBe(text.replace(/\s+/g, " ").trim());
  });

  it("an unterminated element or tag drops the rest instead of leaking markup", () => {
    expect(htmlToText("before<script>never closed and <b>more")).toBe("before");
    expect(htmlToText("before<div class='x")).toBe("before");
    expect(htmlToText("before<!-- never closed")).toBe("before");
  });

  it("never returns markup that could be rendered as an active element", () => {
    const text = htmlToText(
      '<img src=x onerror=alert(1)><svg/onload=alert(1)><iframe src="javascript:x"></iframe>&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    // Entities decode to TEXT; the result is stored and shown as text, never as HTML (the inbox never renders email HTML).
    expect(text).not.toMatch(/<(img|svg|iframe)/i);
  });

  it("hostile inputs finish quickly (no backtracking, no quadratic scans)", () => {
    const inputs = [
      "<script>".repeat(60_000),
      "<p>".repeat(160_000),
      "<".repeat(400_000),
      "<script></script>".repeat(30_000),
      "&".repeat(400_000),
      `<a ${"x ".repeat(200_000)}`,
      "<!--".repeat(100_000),
    ];
    const started = Date.now();
    for (const input of inputs) htmlToText(input);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("input beyond the bound is cut before any work", () => {
    expect(htmlToText("a".repeat(MAX_HTML_CHARS * 3)).length).toBeLessThanOrEqual(MAX_HTML_CHARS);
  });
});

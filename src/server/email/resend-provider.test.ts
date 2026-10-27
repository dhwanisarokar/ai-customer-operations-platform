import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_KEY,
  WEBHOOK_SECRET,
  accepted,
  errorReply,
  forbidNetwork,
  json,
  mockResend,
} from "../../../tests/helpers/resend-mock";
import { sampleOutbound } from "../../../tests/helpers/email-provider-contract";
import { assessProvider } from "./provider-policy";
import {
  RESEND_API_URL,
  RESEND_SENDING,
  ResendEmailProvider,
  classifyHttpFailure,
  createResendProvider,
  type ResendFetch,
} from "./resend-provider";
import { requiredKeyRetentionMs, reconciliationMode } from "./outbound-state";
import { Secret } from "./secret";

const KEY = "11111111-2222-4333-8444-555555555555";
const message = (over = {}) => sampleOutbound({ idempotencyKey: KEY, ...over });
const make = (fetch: ResendFetch, over: Record<string, unknown> = {}) =>
  new ResendEmailProvider({
    apiKey: new Secret(API_KEY),
    webhookSecret: new Secret(WEBHOOK_SECRET),
    fetch,
    ...over,
  });

describe("ResendEmailProvider: offline", () => {
  const network = { current: forbidNetwork() };
  beforeEach(() => {
    network.current = forbidNetwork();
  });
  afterEach(() => {
    // Nothing in this file may ever reach the real fetch.
    expect(network.current).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  describe("request construction (documented POST /emails contract)", () => {
    it("posts JSON to the Resend endpoint with the bearer key and the idempotency key, and never follows redirects", async () => {
      const mock = mockResend([accepted()]);
      await make(mock.fetch).sendEmail(message());
      expect(mock.calls).toHaveLength(1);
      const [call] = mock.calls;
      expect(call.url).toBe("https://api.resend.com/emails");
      expect(call.url).toBe(RESEND_API_URL);
      expect(call.method).toBe("POST");
      expect(call.headers).toMatchObject({
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": KEY,
      });
      expect(call.redirect).toBe("manual");
    });

    it("maps sender, recipient, subject, plain text and threading headers; one recipient; no html", async () => {
      const mock = mockResend([accepted()]);
      await make(mock.fetch).sendEmail(
        message({
          from: { address: "help@mail.platform.test", name: 'Acme "Support" \\ Team' },
          to: "eve@customer.test",
          subject: "Re: Order help",
          text: "Your order shipped.",
          messageId: "<out-1@mail.platform.test>",
          inReplyTo: "<abc@customer.test>",
          references: ["<root@customer.test>", "<abc@customer.test>"],
        }),
      );
      expect(mock.calls[0].body).toEqual({
        from: '"Acme \\"Support\\" \\\\ Team" <help@mail.platform.test>',
        to: ["eve@customer.test"],
        subject: "Re: Order help",
        text: "Your order shipped.",
        headers: {
          "Message-ID": "<out-1@mail.platform.test>",
          "In-Reply-To": "<abc@customer.test>",
          References: "<root@customer.test> <abc@customer.test>",
        },
        tags: [{ name: "send_id", value: KEY }],
      });
      expect(mock.calls[0].body).not.toHaveProperty("html");
      expect(mock.calls[0].body).not.toHaveProperty("cc");
      expect(mock.calls[0].body).not.toHaveProperty("bcc");
    });

    it("omits the threading headers that do not exist and the tag when the key is not tag-safe", async () => {
      const mock = mockResend([accepted(), accepted()]);
      const provider = make(mock.fetch);
      await provider.sendEmail(message({ inReplyTo: null, references: [] }));
      expect((mock.calls[0].body as { headers: object }).headers).toEqual({
        "Message-ID": "<out-1@mail.platform.test>",
      });
      await provider.sendEmail(message({ idempotencyKey: "key with spaces and ünïcode" }));
      expect(mock.calls[1].body).not.toHaveProperty("tags");
    });

    it("the same send always produces the same body (a retry with the same key cannot be a 'different payload')", async () => {
      const mock = mockResend([accepted(), accepted()]);
      const provider = make(mock.fetch);
      await provider.sendEmail(message());
      await provider.sendEmail(message());
      expect(mock.calls[0].rawBody).toBe(mock.calls[1].rawBody);
      expect(mock.calls[0].headers["Idempotency-Key"]).toBe(
        mock.calls[1].headers["Idempotency-Key"],
      );
    });

    it.each([
      ["subject", { subject: "Hi\r\nBcc: attacker@evil.test" }],
      ["sender name", { from: { address: "support@mail.platform.test", name: "A\nB" } }],
      ["message id", { messageId: "<a\r\nb@x>" }],
      ["in-reply-to", { inReplyTo: "<a\nb@x>" }],
      ["references", { references: ["<a\r\nb@x>"] }],
    ])("refuses header injection in the %s before any request leaves", async (_l, patch) => {
      const mock = mockResend([accepted()]);
      expect(await make(mock.fetch).sendEmail(message(patch))).toEqual({
        ok: false,
        retryable: false,
        code: "unsafe_header",
      });
      expect(mock.calls).toHaveLength(0);
    });

    it("refuses an idempotency key Resend would reject (1-256 characters) without sending", async () => {
      const mock = mockResend([accepted()]);
      for (const key of ["", "k".repeat(257)]) {
        expect(await make(mock.fetch).sendEmail(message({ idempotencyKey: key }))).toEqual({
          ok: false,
          retryable: false,
          code: "invalid_idempotency_key",
        });
      }
      expect(mock.calls).toHaveLength(0);
    });
  });

  describe("success", () => {
    it("returns the provider message id from a valid response (acceptance, not delivery)", async () => {
      const mock = mockResend([accepted("re-msg_123")]);
      expect(await make(mock.fetch).sendEmail(message())).toEqual({
        ok: true,
        providerMessageId: "re-msg_123",
      });
    });

    it.each([
      ["no id", json(200, {})],
      ["an empty id", json(200, { id: "" })],
      ["a non-string id", json(200, { id: 42 })],
      ["an id with whitespace", json(200, { id: "a b" })],
      ["an oversized id", json(200, { id: "x".repeat(300) })],
      ["not JSON", new Response("<html>ok</html>", { status: 200 })],
      ["an empty body", new Response("", { status: 200 })],
    ])(
      "a 2xx with %s is AMBIGUOUS (Resend may hold it), never a success and never a plain failure",
      async (_l, reply) => {
        const mock = mockResend([reply]);
        expect(await make(mock.fetch).sendEmail(message())).toEqual({
          ok: false,
          ambiguous: true,
          code: "malformed_response",
        });
      },
    );
  });

  describe("error classification (documented status codes and error names)", () => {
    it.each([
      [429, "rate_limit_exceeded", { retryable: true, code: "rate_limited" }],
      [429, "daily_quota_exceeded", { retryable: true, code: "quota_exceeded" }],
      [429, "monthly_quota_exceeded", { retryable: true, code: "quota_exceeded" }],
      [500, "application_error", { retryable: true, code: "provider_error" }],
      [503, "service_unavailable", { retryable: true, code: "provider_error" }],
      [502, null, { retryable: true, code: "provider_error" }],
      [409, "concurrent_idempotent_requests", { retryable: true, code: "concurrent_request" }],
      [409, "resource_locked", { retryable: true, code: "resource_locked" }],
      [401, "missing_api_key", { retryable: false, code: "auth_failed" }],
      [401, "validation_error", { retryable: false, code: "auth_failed" }],
      [401, "restricted_api_key", { retryable: false, code: "auth_failed" }],
      [403, "validation_error", { retryable: false, code: "provider_forbidden" }],
      [403, "suspended_api_key", { retryable: false, code: "provider_forbidden" }],
      [400, "validation_error", { retryable: false, code: "invalid_request" }],
      [400, "invalid_idempotency_key", { retryable: false, code: "invalid_request" }],
      [422, "missing_required_field", { retryable: false, code: "invalid_request" }],
      [404, "not_found", { retryable: false, code: "provider_endpoint_error" }],
      [405, "method_not_allowed", { retryable: false, code: "provider_endpoint_error" }],
      [418, null, { retryable: false, code: "unexpected_status" }],
      [301, null, { retryable: false, code: "unexpected_status" }],
    ])("%i %s -> %j", async (status, name, expected) => {
      const mock = mockResend([name ? errorReply(status, name) : new Response("", { status })]);
      expect(await make(mock.fetch).sendEmail(message())).toEqual({ ok: false, ...expected });
    });

    it("a reused key with a DIFFERENT payload is ambiguous (the earlier request may have been accepted), never failed or sent", () => {
      expect(classifyHttpFailure(409, "invalid_idempotent_request")).toEqual({
        ok: false,
        ambiguous: true,
        code: "idempotency_conflict",
      });
      expect(classifyHttpFailure(409, null)).toMatchObject({ ambiguous: true });
    });

    it("the provider's error text is never returned: codes are short machine codes", async () => {
      const mock = mockResend([errorReply(400, "validation_error")]);
      const result = await make(mock.fetch).sendEmail(message());
      expect(JSON.stringify(result)).not.toMatch(/provider text|never be stored/);
      expect((result as { code: string }).code).toMatch(/^[a-z0-9_]{1,64}$/);
    });

    it("an unreadable or oversized error body still classifies by status", async () => {
      const mock = mockResend([new Response("x".repeat(100_000), { status: 503 })]);
      expect(await make(mock.fetch).sendEmail(message())).toMatchObject({
        retryable: true,
        code: "provider_error",
      });
    });
  });

  describe("network failures, timeouts and ambiguity", () => {
    it("a connection error is ambiguous, not a plain failure (the request may have been written)", async () => {
      const mock = mockResend([new TypeError("fetch failed")]);
      expect(await make(mock.fetch).sendEmail(message())).toEqual({
        ok: false,
        ambiguous: true,
        code: "network_error",
      });
    });

    it("a request that hangs is aborted at the adapter's own timeout and reported as an ambiguous timeout", async () => {
      const mock = mockResend(["hang"]);
      const result = await make(mock.fetch, { requestTimeoutMs: 25 }).sendEmail(message());
      expect(result).toEqual({ ok: false, ambiguous: true, code: "timeout" });
    });

    it("the platform's own abort is honoured and also ambiguous (aborting never proves nothing was sent)", async () => {
      const mock = mockResend(["hang"]);
      const controller = new AbortController();
      const pending = make(mock.fetch).sendEmail(message(), { signal: controller.signal });
      controller.abort();
      expect(await pending).toMatchObject({ ok: false, ambiguous: true });
    });

    it("never throws, whatever the transport does", async () => {
      const throwing: ResendFetch = () => {
        throw new Error("boom");
      };
      // A synchronous throw from the transport is a bug in the transport, still classified, never propagated.
      await expect(make(throwing).sendEmail(message())).resolves.toMatchObject({
        ok: false,
        ambiguous: true,
      });
    });
  });

  describe("duplicate prevention is the provider's documented idempotency, and is declared honestly", () => {
    it("declares 24-hour key retention, no lookup and no late-acceptance bound (none is documented)", () => {
      expect(RESEND_SENDING).toEqual({
        idempotentByKey: true,
        keyRetentionMs: 24 * 3600_000,
        lookupByKey: false,
        lookupConsistency: "none",
        lookupSettleMs: null,
        lookupRetentionMs: null,
        lateAcceptanceCeilingMs: null,
      });
      expect(RESEND_SENDING.keyRetentionMs!).toBeGreaterThanOrEqual(requiredKeyRetentionMs());
      expect(reconciliationMode(RESEND_SENDING)).toBe("idempotent");
      expect("findSendByKey" in make(mockResend().fetch)).toBe(false);
    });

    it("is declared, not verified: production refuses to send with it; development accepts it", () => {
      const provider = make(mockResend().fetch);
      expect(provider.readiness).toEqual({ status: "declared", evidence: null });
      expect(assessProvider(provider, { production: true })).toEqual({
        ok: false,
        reasons: ["not_verified_for_production"],
      });
      expect(assessProvider(provider, { production: false })).toMatchObject({
        ok: true,
        mode: "idempotent",
      });
    });
  });

  describe("receiving mail is not supported (and says so)", () => {
    it("refuses to provision an address, so an organization cannot be switched on for a channel that cannot receive replies", async () => {
      expect(await make(mockResend().fetch).ensureAddress()).toEqual({
        ok: false,
        code: "receiving_not_supported",
      });
      expect(await make(mockResend().fetch).fetchInboundEmail()).toBeNull();
    });
  });

  describe("secrets", () => {
    it("the credentials never appear when the adapter is printed, serialized or inspected", () => {
      const provider = make(mockResend().fetch);
      const text = [
        JSON.stringify(provider),
        String(provider),
        inspect(provider, { depth: 6, showHidden: true }),
      ].join(" ");
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(WEBHOOK_SECRET);
    });

    it("the key is sent only in the Authorization header: not in the URL, the body, or a result", async () => {
      const mock = mockResend([
        accepted(),
        errorReply(401, "missing_api_key"),
        new TypeError(`bad ${API_KEY}`),
      ]);
      const provider = make(mock.fetch);
      const results = [
        await provider.sendEmail(message()),
        await provider.sendEmail(message()),
        await provider.sendEmail(message()),
      ];
      for (const call of mock.calls) {
        expect(call.url).not.toContain(API_KEY);
        expect(call.rawBody).not.toContain(API_KEY);
      }
      expect(JSON.stringify(results)).not.toContain(API_KEY);
    });
  });

  describe("construction from the environment (no fallback to the fake)", () => {
    it("builds from a usable key and an optional valid signing secret", () => {
      expect(createResendProvider({ EMAIL_PROVIDER_API_KEY: API_KEY })?.name).toBe("resend");
      expect(
        createResendProvider({
          EMAIL_PROVIDER_API_KEY: API_KEY,
          EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
        })?.name,
      ).toBe("resend");
    });

    it.each([
      ["no key", {}],
      ["a blank key", { EMAIL_PROVIDER_API_KEY: "   " }],
      ["a key without the re_ prefix", { EMAIL_PROVIDER_API_KEY: "sk_test_0123456789abcdef" }],
      [
        "a malformed signing secret",
        { EMAIL_PROVIDER_API_KEY: API_KEY, EMAIL_WEBHOOK_SECRET: "whsec_not base64!" },
      ],
      [
        "a signing secret without the whsec_ prefix",
        { EMAIL_PROVIDER_API_KEY: API_KEY, EMAIL_WEBHOOK_SECRET: "plain-secret-0123456789abcdef" },
      ],
    ])("%s gives NO provider (never the fake)", (_l, env) => {
      expect(createResendProvider(env)).toBeNull();
    });
  });
});

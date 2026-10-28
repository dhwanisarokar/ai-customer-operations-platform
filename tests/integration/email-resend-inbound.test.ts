import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as inboundRoute } from "@/app/api/email/inbound/route";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import { ingestInboundEmail } from "@/server/email/inbound";
import {
  createOutboundReply,
  processEmailSendJob,
  type OutboundDeps,
} from "@/server/email/outbound";
import { ResendEmailProvider } from "@/server/email/resend-provider";
import { normalizeReceivedEmail } from "@/server/email/resend-inbound";
import { Secret } from "@/server/email/secret";
import { metrics } from "@/server/observability/metrics";
import { emailDeliveryRepository } from "@/server/repositories/email-delivery";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { emailSuppressionRepository } from "@/server/repositories/email-suppression";
import { auth } from "../helpers/email-auth";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import {
  API_KEY,
  WEBHOOK_SECRET,
  accepted,
  errorReply,
  forbidNetwork,
  json,
  mockResend,
  resendEvent,
  signedResendWebhook,
  type MockReply,
} from "../helpers/resend-mock";
import { as, seedCustomer, setupTenants } from "../helpers/tenants";

vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

const DOMAIN = "mail.platform.test";
const ADDRESS_A = `help-a@${DOMAIN}`;
const ADDRESS_B = `help-b@${DOMAIN}`;
const RECEIVING = "https://api.resend.com/emails/receiving/";
let counter = 0;

/**
 * INBOUND through Resend, in the full pipeline (verified webhook -> mocked receiving API -> the platform's own ingestion, routing,
 * replay ledger and held queue) against disposable PostgreSQL. The Resend API is a MOCK and `forbidNetwork` fails any test that
 * reaches the real network: no request leaves the process and no email is sent or received. These tests prove how the PLATFORM
 * handles what the adapter hands over; they cannot prove what Resend really sends (see the sandbox checklist in
 * docs/email-provider-readiness.md).
 */
describeDb("Resend inbound email in the full pipeline (mocked API only)", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let mock = mockResend();
  let blocked: ReturnType<typeof forbidNetwork>;
  const db = async () => (await import("@/db/client")).getDb();

  const provider = (over: { webhookSecret?: Secret | null } = {}) =>
    new ResendEmailProvider({
      apiKey: new Secret(API_KEY),
      webhookSecret: "webhookSecret" in over ? over.webhookSecret : new Secret(WEBHOOK_SECRET),
      fetch: (url, init) => mock.fetch(url, init),
      platformDomain: DOMAIN,
    });

  async function enableEmail(
    organizationId: string,
    address: string,
    opts: { enabled?: boolean; status?: "ACTIVE" | "PENDING_VERIFICATION" } = {},
  ) {
    await emailSettingsRepository.create({
      organizationId,
      localPart: address.split("@")[0],
      supportAddress: address,
      fromName: "Support",
    });
    await emailSettingsRepository.setStatus(organizationId, opts.status ?? "ACTIVE", null);
    if (opts.enabled !== false) await emailSettingsRepository.setEnabled(organizationId, true);
  }

  /** A `GET /emails/receiving/{id}` response in the documented shape. */
  const message = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    from: "eve@customer.test",
    to: [ADDRESS_A],
    cc: [],
    received_for: [ADDRESS_A],
    subject: "Help with my order",
    text: "My order has not arrived.",
    headers: { from: "Eve Example <eve@customer.test>" },
    message_id: `<m${++counter}@customer.test>`,
    created_at: new Date().toISOString(),
    attachments: [],
    authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
    ...over,
  });

  /** The `email.received` notification, signed like Resend would (a pointer: no body, no headers). */
  const notification = (
    id: string,
    svixId = `msg_${++counter}`,
    extra: Record<string, unknown> = {},
  ) =>
    signedResendWebhook(
      resendEvent("email.received", {
        email_id: id,
        from: "eve@customer.test",
        to: [ADDRESS_A],
        received_for: [ADDRESS_A],
        ...extra,
      }),
      { id: svixId },
    );
  const post = (request: { headers: Record<string, string>; rawBody: string }) =>
    handleInboundWebhook(request);
  const deliver = (reply: MockReply | MockReply[], id = `rcv-${++counter}`, svixId?: string) => {
    mock = mockResend(Array.isArray(reply) ? reply : [reply]);
    return post(notification(id, svixId));
  };

  const snapshot = async () => {
    const c = await db();
    return {
      customers: await c.customer.count(),
      conversations: await c.conversation.count(),
      messages: await c.message.count(),
      emailMessages: await c.emailMessage.count(),
      held: await c.emailHeldMessage.count(),
      ledger: await c.emailWebhookEvent.count(),
      deliveryEvents: await c.emailDeliveryEvent.count(),
      suppressions: await c.emailSuppression.count(),
      suppressionAudits: await c.emailSuppressionAudit.count(),
      sends: await c.outboundEmail.findMany({ orderBy: { id: "asc" } }),
    };
  };
  const ledger = async () =>
    (await (await db()).emailWebhookEvent.findMany()).map((row) => `${row.outcome}:${row.reason}`);

  beforeEach(async () => {
    blocked = forbidNetwork();
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("EMAIL_PROVIDER_API_KEY", API_KEY);
    vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
    const { resetServerEnvForTesting } = await import("@/lib/env");
    resetServerEnvForTesting();
    await resetDatabase();
    t = await setupTenants();
    mock = mockResend();
    setEmailProviderForTesting(provider());
    setAutomationQueueForTesting(new RecordingQueue());
    await enableEmail(t.orgA.id, ADDRESS_A);
    await enableEmail(t.orgB.id, ADDRESS_B);
    as(t.adminA);
    metrics.reset();
  });

  afterEach(() => {
    expect(blocked).not.toHaveBeenCalled(); // nothing reached the real network
    setEmailProviderForTesting(undefined);
    setAutomationQueueForTesting(undefined);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await disconnectDatabase();
  });

  describe("a verified message is fetched and handled by the platform's own pipeline", () => {
    it("is stored for review (held), never turned into a customer or conversation: Resend gives verdicts, not the domain that passed", async () => {
      const res = await deliver(
        json(200, message("rcv-1", { text: "Please help", subject: "Order 42" })),
        "rcv-1",
        "msg_one",
      );
      expect(res).toEqual({ status: 200, body: { status: "held", results: ["held"] } });
      const c = await db();
      const held = await c.emailHeldMessage.findFirstOrThrow();
      expect(held).toMatchObject({
        organizationId: t.orgA.id,
        reason: "UNAUTHENTICATED_SENDER",
        providerMessageId: "resend:rcv-1",
        fromAddress: "eve@customer.test",
        fromName: "Eve Example",
        subject: "Order 42",
        body: "Please help",
        spf: "none",
        dkim: "none",
      });
      expect(await c.customer.count()).toBe(0);
      expect(await c.conversation.count()).toBe(0);
      expect(await c.message.count()).toBe(0);
      expect(await ledger()).toEqual(["HELD:null"]);
      // Exactly one request left the adapter: the documented fetch by id.
      expect(mock.calls.map((x) => `${x.method} ${x.url}`)).toEqual([
        `GET ${RECEIVING}rcv-1?html_format=cid`,
      ]);
    });

    it("provider verdicts that read 'pass' (SPF, DKIM, DMARC) still never authenticate the sender", async () => {
      await deliver(
        json(
          200,
          message("rcv-1", { authentication: { spf: "pass", dkim: "pass", dmarc: "pass" } }),
        ),
        "rcv-1",
      );
      expect((await (await db()).emailHeldMessage.findFirstOrThrow()).reason).toBe(
        "UNAUTHENTICATED_SENDER",
      );
      expect(await (await db()).customer.count()).toBe(0);
    });

    it("composes with the platform: once domain evidence exists, the same adapter output threads a reply into ITS organization's conversation only", async () => {
      // Org A has a conversation with Eve; we send her an email (so her reply can thread on our Message-ID).
      as(t.adminA);
      const customer = await seedCustomer(t.orgA.id, {
        firstName: "Eve",
        email: "eve@customer.test",
      });
      const conversation = await (
        await db()
      ).conversation.create({
        data: {
          organizationId: t.orgA.id,
          customerId: customer.id,
          subject: "Order help",
          channel: "EMAIL",
          lastMessageAt: new Date(),
        },
      });
      const deps: OutboundDeps = {
        now: () => new Date(),
        random: () => 0.5,
        sendTimeoutMs: 500,
        leaseMs: 60_000,
      };
      const ctx = await requireOrganizationContext();
      const { sendId } = await createOutboundReply(
        ctx,
        conversation.id,
        { body: "Shipped." },
        deps,
      );
      mock = mockResend([accepted("re-out-1")]);
      await processEmailSendJob(
        {
          kind: "email-send",
          executionId: `email-send-${sendId}-0`,
          organizationId: t.orgA.id,
          sendId,
        },
        deps,
      );
      const sent = await (await db()).outboundEmail.findUniqueOrThrow({ where: { id: sendId } });

      const normalized = normalizeReceivedEmail(
        message("rcv-9", {
          headers: { "in-reply-to": sent.rfcMessageId, references: sent.rfcMessageId },
          text: "Thanks!",
        }),
        "rcv-9",
      );
      if (!normalized || "permanent" in normalized) throw new Error("expected a message");
      // Simulate the future evidence only for this composition test: the adapter itself reports `none`.
      const results = await ingestInboundEmail({
        ...normalized,
        senderAuth: auth.aligned("customer.test"),
      });
      expect(results).toEqual([
        expect.objectContaining({
          status: "processed",
          organizationId: t.orgA.id,
          conversationId: conversation.id,
          newConversation: false,
        }),
      ]);
      expect(await (await db()).conversation.count()).toBe(1);

      // The same ids presented to ANOTHER organization's address attach to nothing there (its threads are its own).
      const foreign = await ingestInboundEmail({
        ...normalized,
        providerMessageId: "resend:rcv-10",
        deliveredTo: [ADDRESS_B],
        senderAuth: auth.aligned("customer.test"),
      });
      expect(foreign).toEqual([
        expect.objectContaining({
          status: "processed",
          organizationId: t.orgB.id,
          newConversation: true,
        }),
      ]);
      expect(
        (await (await db()).conversation.findMany({ where: { organizationId: t.orgB.id } })).every(
          (c) => c.id !== conversation.id,
        ),
      ).toBe(true);
    });
  });

  describe("routing by `received_for` against the platform's own address model", () => {
    it("an unknown address is ignored with nothing stored", async () => {
      const res = await deliver(
        json(200, message("rcv-1", { received_for: [`nobody@${DOMAIN}`] })),
        "rcv-1",
      );
      expect(res.body.status).toBe("ignored");
      expect(await ledger()).toEqual(["IGNORED:unknown_recipient"]);
      expect((await snapshot()).held).toBe(0);
    });

    it.each([
      ["disabled", { enabled: false }],
      ["not verified", { status: "PENDING_VERIFICATION" as const }],
    ])("an address that is %s is ignored: it never routes", async (_label, opts) => {
      await (await db()).emailSettings.deleteMany({ where: { organizationId: t.orgB.id } });
      await enableEmail(t.orgB.id, ADDRESS_B, opts);
      const res = await deliver(
        json(200, message("rcv-1", { received_for: [ADDRESS_B], to: [ADDRESS_B] })),
        "rcv-1",
      );
      expect(res.body.status).toBe("ignored");
      expect((await snapshot()).held).toBe(0);
    });

    it("the organization comes from the address and nothing else: spoofed metadata in the webhook and in the message changes nothing", async () => {
      mock = mockResend([
        json(
          200,
          message("rcv-1", {
            organizationId: t.orgB.id,
            to: [ADDRESS_B],
            cc: [ADDRESS_B],
            headers: { "x-organization-id": t.orgB.id },
            metadata: { org: t.orgB.id },
          }),
        ),
      ]);
      const res = await post(
        notification("rcv-1", "msg_1", {
          organizationId: t.orgB.id,
          to: [ADDRESS_B],
          received_for: [ADDRESS_B],
        }),
      );
      expect(res.body.status).toBe("held");
      expect((await (await db()).emailHeldMessage.findFirstOrThrow()).organizationId).toBe(
        t.orgA.id,
      );
    });

    it("To, Cc and Bcc never route: a message received for A that names B in the headers goes to A only", async () => {
      await deliver(
        json(200, message("rcv-1", { to: [ADDRESS_B], cc: [ADDRESS_B], bcc: [ADDRESS_B] })),
        "rcv-1",
      );
      expect((await (await db()).emailHeldMessage.findMany()).map((h) => h.organizationId)).toEqual(
        [t.orgA.id],
      );
    });

    it("a message with no `received_for` (several recipients) is acknowledged and NEVER guessed from To", async () => {
      for (const received_for of [[], undefined]) {
        const id = `rcv-${++counter}`;
        const res = await deliver(json(200, message(id, { received_for, to: [ADDRESS_A] })), id);
        expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      }
      expect(await ledger()).toEqual(["IGNORED:fetch_unroutable", "IGNORED:fetch_unroutable"]);
      expect((await snapshot()).held).toBe(0);
      expect(metrics.total("email_fetch_permanent_total", { reason: "unroutable" })).toBe(2);
    });

    it("several recipients of different organizations each get their own isolated copy (at most five organizations)", async () => {
      const res = await deliver(
        json(200, message("rcv-1", { received_for: [ADDRESS_A, ADDRESS_B] })),
        "rcv-1",
      );
      expect(res.body.results).toEqual(["held", "held"]);
      expect(
        (await (await db()).emailHeldMessage.findMany()).map((h) => h.organizationId).sort(),
      ).toEqual([t.orgA.id, t.orgB.id].sort());
    });

    it("an alias with a plus tag is not interpreted: it matches no address and is ignored", async () => {
      const res = await deliver(
        json(200, message("rcv-1", { received_for: [`help-a+tag@${DOMAIN}`] })),
        "rcv-1",
      );
      expect(res.body.status).toBe("ignored");
      expect(await ledger()).toEqual(["IGNORED:unknown_recipient"]);
    });
  });

  describe("idempotency and retries", () => {
    it("a repeated notification (same svix-id) is a duplicate: nothing is fetched or stored again", async () => {
      const request = notification("rcv-1", "msg_dup");
      mock = mockResend([json(200, message("rcv-1"))]);
      expect((await post(request)).body.status).toBe("held");
      expect(await post(request)).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(mock.calls).toHaveLength(1);
      expect((await snapshot()).held).toBe(1);
    });

    it("the same MESSAGE announced twice (two svix ids) is stored once: the provider message id is unique per organization", async () => {
      const reply = () => json(200, message("rcv-1"));
      expect((await deliver(reply(), "rcv-1", "msg_a")).body.status).toBe("held");
      expect((await deliver(reply(), "rcv-1", "msg_b")).body.status).toBe("duplicate");
      expect((await snapshot()).held).toBe(1);
    });

    it("concurrent deliveries of one notification store one message", async () => {
      const request = notification("rcv-1", "msg_race");
      mock = mockResend(() => json(200, message("rcv-1")));
      const results = await Promise.all([
        post(request),
        post(request),
        post(request),
        post(request),
      ]);
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect((await snapshot()).held).toBe(1);
      expect((await snapshot()).ledger).toBe(1);
    });

    it("concurrent deliveries of one message under different svix ids store one message", async () => {
      mock = mockResend(() => json(200, message("rcv-1")));
      await Promise.all([1, 2, 3].map((n) => post(notification("rcv-1", `msg_p${n}`))));
      expect((await snapshot()).held).toBe(1);
    });

    it.each<[string, MockReply]>([
      ["not available yet (404)", errorReply(404, "not_found")],
      ["our credential refused (401)", errorReply(401, "validation_error")],
      ["rate limited (429)", errorReply(429, "rate_limit_exceeded")],
      ["a server error (500)", errorReply(500, "application_error")],
      ["a transport error", new TypeError("fetch failed")],
    ])(
      "when the message is %s: 503, NOTHING is recorded, and the provider's retry succeeds",
      async (_label, failure) => {
        const request = notification("rcv-1", "msg_retry");
        mock = mockResend([failure, json(200, message("rcv-1"))]);
        expect(await post(request)).toEqual({ status: 503, body: { status: "unavailable" } });
        expect(await snapshot()).toMatchObject({
          ledger: 0,
          held: 0,
          customers: 0,
          conversations: 0,
        });
        expect((await post(request)).body.status).toBe("held");
        expect((await snapshot()).ledger).toBe(1);
      },
    );

    it("a database failure after the fetch is a server error (retried), not a lost message", async () => {
      const request = notification("rcv-1", "msg_dbfail");
      mock = mockResend(() => json(200, message("rcv-1")));
      vi.spyOn(emailInboundRepository, "createHeld").mockRejectedValueOnce(new Error("db down"));
      await expect(post(request)).rejects.toThrow("db down");
      expect(await snapshot()).toMatchObject({ ledger: 0, held: 0 });
      expect((await post(request)).body.status).toBe("held");
    });

    it("an event is never acknowledged before its durable state exists: the ledger entry is written after the message", async () => {
      const create = vi.spyOn(emailInboundRepository, "createHeld");
      const record = vi.spyOn(emailInboundRepository, "recordWebhookEvent");
      await deliver(json(200, message("rcv-1")), "rcv-1");
      expect(create).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(record.mock.invocationCallOrder[0]);
    });
  });

  describe("permanent problems are acknowledged, not retried forever", () => {
    it.each<[string, MockReply, string]>([
      ["a response that is not JSON", new Response("<html>", { status: 200 }), "malformed"],
      ["a response of the wrong shape", json(200, { hello: "world" }), "malformed"],
      ["a response about another message", json(200, message("someone-else")), "malformed"],
      ["an unusable sender", json(200, message("rcv-x", { from: "nobody" })), "malformed"],
      [
        "an oversized response",
        new Response(JSON.stringify(message("rcv-x", { html: "x".repeat(6 * 1024 * 1024) })), {
          status: 200,
        }),
        "too_large",
      ],
      [
        "a rejected request (422 invalid_parameter)",
        errorReply(422, "invalid_parameter"),
        "rejected",
      ],
      [
        "a message that was over the account's quota when received (403 email_above_quota)",
        errorReply(403, "email_above_quota"),
        "over_quota",
      ],
    ])("%s", async (_label, reply, reason) => {
      mock = mockResend([reply]);
      const res = await post(notification("rcv-x", "msg_perm"));
      expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      expect(await ledger()).toEqual([`IGNORED:fetch_${reason}`]);
      expect(await snapshot()).toMatchObject({
        held: 0,
        customers: 0,
        conversations: 0,
        messages: 0,
      });
      expect(metrics.total("email_fetch_permanent_total", { reason })).toBe(1);
    });
  });

  describe("content and attachments (stored as text and metadata only)", () => {
    it("HTML-only mail is stored as plain text, never as markup", async () => {
      await deliver(
        json(
          200,
          message("rcv-1", {
            text: "",
            html: '<p>Hello <b>there</b></p><script>alert(1)</script><img src="http://169.254.169.254/x" onerror="x()">',
          }),
        ),
        "rcv-1",
      );
      const held = await (await db()).emailHeldMessage.findFirstOrThrow();
      expect(held.body).toBe("Hello there");
      expect(held.body).not.toMatch(/[<>]|script|onerror/);
    });

    it("attachments are metadata only: cleaned, bounded, and NOTHING is downloaded (no URL of the response is ever requested)", async () => {
      await deliver(
        json(
          200,
          message("rcv-1", {
            raw: { download_url: "https://evil.test/raw.eml", expires_at: "2099-01-01T00:00:00Z" },
            html: '<a href="https://evil.test/click">x</a>',
            attachments: [
              {
                id: "a1",
                filename: "invoice.pdf",
                content_type: "application/pdf",
                size: 2048,
                download_url: "http://127.0.0.1:9/a1",
              },
              {
                id: "a2",
                filename: "../../etc/passwd\r\n.exe",
                content_type: "application/x-msdownload\nX-Evil: 1",
                size: -1,
              },
              { id: "a3", filename: null, content_type: null, size: null },
            ],
          }),
        ),
        "rcv-1",
      );
      const held = await (await db()).emailHeldMessage.findFirstOrThrow();
      const attachments = held.attachments as {
        filename: string;
        contentType: string;
        size: number;
      }[];
      expect(attachments).toHaveLength(3);
      expect(attachments[0]).toEqual({
        filename: "invoice.pdf",
        contentType: "application/pdf",
        size: 2048,
      });
      for (const a of attachments) {
        expect(a.filename).not.toMatch(/[\r\n]/);
        expect(a.contentType).not.toMatch(/[\r\n]/);
        expect(a.size).toBeGreaterThanOrEqual(0);
      }
      expect(mock.calls.map((c) => c.url)).toEqual([`${RECEIVING}rcv-1?html_format=cid`]);
      expect(JSON.stringify(held)).not.toContain("evil.test");
    });

    it("an oversized body is cut to the platform's bounds; a hostile subject cannot inject headers", async () => {
      await deliver(
        json(
          200,
          message("rcv-1", {
            text: "x".repeat(250_000),
            subject: "Hi\r\nBcc: attacker@evil.test\r\n" + "s".repeat(2000),
          }),
        ),
        "rcv-1",
      );
      const held = await (await db()).emailHeldMessage.findFirstOrThrow();
      expect(held.body.length).toBeLessThanOrEqual(10_000);
      expect(held.subject).not.toMatch(/[\r\n]/);
      expect(held.subject.length).toBeLessThanOrEqual(500);
    });

    it("automated mail and failure notices fetched through Resend are dropped before storage, by the platform's own classification", async () => {
      for (const headers of [
        { "auto-submitted": "auto-replied" },
        { precedence: "bulk" },
        { "list-id": "<news.x.test>" },
        { "return-path": "<>" },
        { "content-type": "multipart/report; report-type=delivery-status; boundary=b" },
      ]) {
        const id = `rcv-${++counter}`;
        const res = await deliver(json(200, message(id, { headers })), id);
        expect(res.body.status).toBe("ignored");
      }
      expect(
        (await ledger()).every((entry) =>
          /^IGNORED:(automated|delivery_failure_notice)$/.test(entry),
        ),
      ).toBe(true);
      expect(await snapshot()).toMatchObject({
        held: 0,
        customers: 0,
        conversations: 0,
        messages: 0,
      });
    });
  });

  describe("forged and malformed webhooks reach nothing", () => {
    const spies = () => [
      vi.spyOn(emailInboundRepository, "hasWebhookEvent"),
      vi.spyOn(emailInboundRepository, "recordWebhookEvent"),
      vi.spyOn(emailInboundRepository, "findDeliveryTargets"),
      vi.spyOn(emailInboundRepository, "createHeld"),
      vi.spyOn(emailInboundRepository, "createEmailMessage"),
    ];

    it("unsigned, forged, tampered, stale, wrong-key and no-secret requests: 4xx, no fetch, no state, no trusted code", async () => {
      const genuine = notification("rcv-1", "msg_g");
      const stale = signedResendWebhook(resendEvent("email.received", { email_id: "rcv-1" }), {
        at: new Date(Date.now() - 3600_000),
      });
      const wrongKey = signedResendWebhook(resendEvent("email.received", { email_id: "rcv-1" }), {
        key: Buffer.alloc(24, 3),
      });
      const requests: [{ headers: Record<string, string>; rawBody: string }, number][] = [
        [{ ...genuine, headers: {} }, 400],
        [{ ...genuine, headers: { ...genuine.headers, "svix-signature": "v1,AAAA" } }, 401],
        [{ ...genuine, rawBody: genuine.rawBody.replace("rcv-1", "rcv-2") }, 401],
        [stale, 401],
        [wrongKey, 401],
      ];
      mock = mockResend(() => json(200, message("rcv-1")));
      const before = await snapshot();
      const all = spies();
      for (const [request, status] of requests) expect((await post(request)).status).toBe(status);
      setEmailProviderForTesting(provider({ webhookSecret: null }));
      expect((await post(genuine)).status).toBe(401);
      expect(mock.calls).toHaveLength(0);
      expect(await snapshot()).toEqual(before);
      for (const spy of all) expect(spy).not.toHaveBeenCalled();

      // The control: correctly signed with the right key, it reaches every one of them.
      setEmailProviderForTesting(provider());
      expect((await post(genuine)).status).toBe(200);
      expect(mock.calls).toHaveLength(1);
      expect(all[0]).toHaveBeenCalled();
      expect(all[2]).toHaveBeenCalled();
      expect(all[3]).toHaveBeenCalled();
    });

    it("through the real route: oversized, lying Content-Length, unsigned and forged are refused before any fetch", async () => {
      mock = mockResend(() => json(200, message("rcv-1")));
      const post2 = (headers: Record<string, string>, body: string) =>
        inboundRoute(
          new Request("http://localhost/api/email/inbound", { method: "POST", headers, body }),
          { params: Promise.resolve({}) } as never,
        );
      const genuine = notification("rcv-1", "msg_r");
      expect((await post2({}, "x".repeat(256 * 1024 + 1))).status).toBe(413);
      expect(
        (
          await post2(
            { ...genuine.headers, "content-length": String(256 * 1024 + 1) },
            genuine.rawBody,
          )
        ).status,
      ).toBe(413);
      expect((await post2({}, genuine.rawBody)).status).toBe(400);
      expect(
        (await post2({ ...genuine.headers, "svix-signature": "v1,AAAA" }, genuine.rawBody)).status,
      ).toBe(401);
      expect(mock.calls).toHaveLength(0);
      expect(await snapshot()).toMatchObject({ ledger: 0, held: 0 });
      expect((await post2(genuine.headers, genuine.rawBody)).status).toBe(200);
    });

    it("the response never carries a secret, the signature, or the message", async () => {
      const genuine = notification("rcv-1", "msg_leak");
      mock = mockResend(() => json(200, message("rcv-1", { text: "TOP SECRET BODY" })));
      const text = JSON.stringify([
        await post({ ...genuine, headers: { ...genuine.headers, "svix-signature": "v1,AAAA" } }),
        await post(genuine),
      ]);
      for (const secret of [
        WEBHOOK_SECRET,
        API_KEY,
        "TOP SECRET BODY",
        "v1,AAAA",
        "eve@customer.test",
      ])
        expect(text).not.toContain(secret);
    });
  });

  describe("bounce hygiene and suppression boundaries are untouched", () => {
    async function sentEmail() {
      as(t.adminA);
      const customer = await seedCustomer(t.orgA.id, {
        firstName: "Eve",
        email: "eve@customer.test",
      });
      const conversation = await (
        await db()
      ).conversation.create({
        data: {
          organizationId: t.orgA.id,
          customerId: customer.id,
          subject: "Order help",
          channel: "EMAIL",
          lastMessageAt: new Date(),
        },
      });
      const deps: OutboundDeps = {
        now: () => new Date(),
        random: () => 0.5,
        sendTimeoutMs: 500,
        leaseMs: 60_000,
      };
      const ctx = await requireOrganizationContext();
      const { sendId } = await createOutboundReply(
        ctx,
        conversation.id,
        { body: "Shipped." },
        deps,
      );
      mock = mockResend([accepted("re-out-1")]);
      await processEmailSendJob(
        {
          kind: "email-send",
          executionId: `email-send-${sendId}-0`,
          organizationId: t.orgA.id,
          sendId,
        },
        deps,
      );
      return await (await db()).outboundEmail.findUniqueOrThrow({ where: { id: sendId } });
    }

    it("a bounce-LIKE inbound message (from MAILER-DAEMON, naming our Message-ID and recipient, with a delivery-status report) changes no send, receipt or suppression", async () => {
      const send = await sentEmail();
      const before = await snapshot();
      await deliver(
        json(
          200,
          message("rcv-b", {
            from: "mailer-daemon@mail.example.test",
            subject: "Undeliverable: Re: Order help",
            text: `550 5.1.1 eve@customer.test: user unknown\nOriginal-Message-ID: ${send.rfcMessageId}`,
            headers: {
              "in-reply-to": send.rfcMessageId,
              "return-path": "<>",
              "content-type": "multipart/report; report-type=delivery-status",
            },
          }),
        ),
        "rcv-b",
      );
      const after = await snapshot();
      expect(after.sends).toEqual(before.sends);
      expect(after.deliveryEvents).toBe(0);
      expect(after.suppressions).toBe(0);
      expect(after.suppressionAudits).toBe(0);
    });

    it("an ordinary customer message that merely LOOKS like a bounce (no automation signals) is only text: no receipt, no suppression", async () => {
      const send = await sentEmail();
      await deliver(
        json(
          200,
          message("rcv-c", {
            text: "Delivery Status Notification (Failure) 550 user unknown",
            headers: { "in-reply-to": send.rfcMessageId },
          }),
        ),
        "rcv-c",
      );
      expect(await (await db()).emailDeliveryEvent.count()).toBe(0);
      expect(await (await db()).emailSuppression.count()).toBe(0);
      expect(
        (await (await db()).outboundEmail.findUniqueOrThrow({ where: { id: send.id } }))
          .deliveryLevel,
      ).toBe("NONE");
    });

    it("the inbound path and the trusted delivery-event path are separate: a signed `email.bounced` still applies once, and an inbound email cannot suppress", async () => {
      const send = await sentEmail();
      await deliver(json(200, message("rcv-d")), "rcv-d");
      expect(await (await db()).emailSuppression.count()).toBe(0);
      const bounce = signedResendWebhook(
        resendEvent("email.bounced", {
          email_id: send.providerMessageId!,
          bounce: { type: "Permanent", subType: "MessageRejected" },
        }),
        { id: "msg_bounce" },
      );
      expect((await post(bounce)).body.status).toBe("processed");
      expect((await post(bounce)).body.status).toBe("duplicate");
      expect(await emailSuppressionRepository.isSuppressed(t.orgA.id, "eve@customer.test")).toBe(
        true,
      );
      expect(await (await db()).emailDeliveryEvent.count()).toBe(1);
      // Both webhook kinds shared the replay ledger without confusing each other.
      expect(await emailDeliveryRepository.findSendsByProviderMessageId("re-out-1")).toHaveLength(
        1,
      );
    });

    it("an `email.bounced` whose id only exists as an INBOUND message id applies to no send", async () => {
      await deliver(json(200, message("rcv-e")), "rcv-e");
      const before = await snapshot();
      const bounce = signedResendWebhook(
        resendEvent("email.bounced", { email_id: "rcv-e", bounce: { type: "Permanent" } }),
        { id: "msg_confused" },
      );
      expect((await post(bounce)).status).toBe(503); // unknown to the outbound side: retried, never applied
      expect(await snapshot()).toEqual(before);
    });
  });
});

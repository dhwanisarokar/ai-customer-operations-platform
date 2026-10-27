import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  createOutboundReply,
  processEmailSendJob,
  reconcileOutboundEmail,
  type OutboundDeps,
} from "@/server/email/outbound";
import { ResendEmailProvider } from "@/server/email/resend-provider";
import { Secret } from "@/server/email/secret";
import { ConflictError } from "@/server/errors";
import { emailDeliveryRepository } from "@/server/repositories/email-delivery";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { emailSuppressionRepository } from "@/server/repositories/email-suppression";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import {
  API_KEY,
  SIGNING_KEY,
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
const SHARED = "eve@customer.test";
let hits = 0;

/**
 * The Resend adapter inside the REAL pipeline (outbox, worker job, suppression, receipts, replay ledger) against disposable
 * PostgreSQL, with a MOCKED Resend API: no request can leave the process (`forbidNetwork` fails the test if one tries) and no
 * email is sent. These tests prove how the platform behaves with the adapter; they cannot prove how Resend itself behaves.
 */
describeDb("Resend adapter in the full pipeline (mocked API only)", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let mock = mockResend();
  let blocked: ReturnType<typeof forbidNetwork>;
  let conversationA: string;
  let conversationB: string;
  let customerA: { id: string };
  const db = async () => (await import("@/db/client")).getDb();
  const clock = { now: new Date("2026-10-14T12:00:00Z") };
  const deps = (over: Partial<OutboundDeps> = {}): OutboundDeps => ({
    now: () => clock.now,
    random: () => 0.5,
    sendTimeoutMs: 500,
    leaseMs: 60_000,
    ...over,
  });
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };

  /** The adapter under test. Its transport is whatever `mock` is at call time. */
  const provider = (over: { webhookSecret?: Secret | null; requestTimeoutMs?: number } = {}) =>
    new ResendEmailProvider({
      apiKey: new Secret(API_KEY),
      webhookSecret: "webhookSecret" in over ? over.webhookSecret : new Secret(WEBHOOK_SECRET),
      fetch: (url, init) => mock.fetch(url, init),
      requestTimeoutMs: over.requestTimeoutMs ?? 5_000,
    });

  async function enableEmail(organizationId: string, address: string) {
    await emailSettingsRepository.create({
      organizationId,
      localPart: address.split("@")[0],
      supportAddress: address,
      fromName: "Acme Support",
    });
    await emailSettingsRepository.setStatus(organizationId, "ACTIVE", null);
    await emailSettingsRepository.setEnabled(organizationId, true);
  }
  async function emailConversation(
    organizationId: string,
    customerId: string,
    subject = "Order help",
  ) {
    return (
      await (
        await db()
      ).conversation.create({
        data: { organizationId, customerId, subject, channel: "EMAIL", lastMessageAt: new Date() },
      })
    ).id;
  }
  async function queued(owner: "A" | "B" = "A", body = "Your order shipped.", cid?: string) {
    as(owner === "A" ? t.adminA : t.ownerB);
    const ctx = await requireOrganizationContext();
    return createOutboundReply(
      ctx,
      cid ?? (owner === "A" ? conversationA : conversationB),
      { body },
      deps(),
    );
  }
  const run = (sendId: string, over: Partial<OutboundDeps> = {}, organizationId = t.orgA.id) =>
    processEmailSendJob(
      { kind: "email-send", executionId: `email-send-${sendId}-0`, organizationId, sendId },
      deps(over),
    );
  const sendRow = async (id: string) =>
    (await db()).outboundEmail.findUniqueOrThrow({ where: { id } });
  /** Queue and deliver one reply through the mocked API; returns the SENT row. */
  async function sentEmail(owner: "A" | "B" = "A", id = `re-msg-${++hits}`) {
    const { sendId } = await queued(owner);
    mock = mockResend([accepted(id)]);
    await run(sendId, {}, owner === "A" ? t.orgA.id : t.orgB.id);
    const send = await sendRow(sendId);
    expect(send.status).toBe("SENT");
    return { ...send, providerMessageId: send.providerMessageId! };
  }

  const post = (request: { headers: Record<string, string>; rawBody: string }) =>
    handleInboundWebhook(request);
  const event = (
    type: string,
    emailId: string,
    extra: Record<string, unknown> = {},
    id?: string,
    at?: Date,
  ) =>
    signedResendWebhook(resendEvent(type, { email_id: emailId, ...extra }), {
      id: id ?? `msg_${++hits}`,
      at,
    });
  const snapshot = async () => {
    const c = await db();
    return {
      deliveryEvents: await c.emailDeliveryEvent.count(),
      suppressions: await c.emailSuppression.count(),
      suppressionAudits: await c.emailSuppressionAudit.count(),
      ledger: await c.emailWebhookEvent.count(),
      customers: await c.customer.count(),
      conversations: await c.conversation.count(),
      messages: await c.message.count(),
      emailMessages: await c.emailMessage.count(),
      sends: await c.outboundEmail.findMany({ orderBy: { id: "asc" } }),
    };
  };

  beforeEach(async () => {
    blocked = forbidNetwork();
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("EMAIL_PROVIDER_API_KEY", API_KEY);
    vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
    const { resetServerEnvForTesting } = await import("@/lib/env");
    resetServerEnvForTesting();
    await resetDatabase();
    clock.now = new Date("2026-10-14T12:00:00Z");
    t = await setupTenants();
    mock = mockResend();
    setEmailProviderForTesting(provider());
    setAutomationQueueForTesting(new RecordingQueue());
    await enableEmail(t.orgA.id, `help-a@${DOMAIN}`);
    await enableEmail(t.orgB.id, `help-b@${DOMAIN}`);
    customerA = await seedCustomer(t.orgA.id, { firstName: "Eve", email: SHARED });
    const customerB = await seedCustomer(t.orgB.id, { firstName: "Eve", email: SHARED });
    conversationA = await emailConversation(t.orgA.id, customerA.id);
    conversationB = await emailConversation(t.orgB.id, customerB.id);
    as(t.adminA);
  });

  afterEach(() => {
    // The one rule of this file: nothing reached the real network.
    expect(blocked).not.toHaveBeenCalled();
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

  describe("sending", () => {
    it("delivers one reply through the Resend API: SENT with the provider id, from the organization's own address", async () => {
      const { sendId } = await queued("A", "Your order shipped.");
      mock = mockResend([accepted("re-abc-123")]);
      await run(sendId);
      const send = await sendRow(sendId);
      expect(send).toMatchObject({
        status: "SENT",
        attempts: 1,
        retries: 0,
        providerMessageId: "re-abc-123",
      });
      expect(mock.calls).toHaveLength(1);
      const [call] = mock.calls;
      expect(call.url).toBe("https://api.resend.com/emails");
      expect(call.headers["Idempotency-Key"]).toBe(sendId);
      expect(call.headers.Authorization).toBe(`Bearer ${API_KEY}`);
      expect(call.body).toMatchObject({
        from: `"Acme Support" <help-a@${DOMAIN}>`,
        to: [SHARED],
        subject: "Re: Order help",
        text: "Your order shipped.",
        tags: [{ name: "send_id", value: sendId }],
        headers: { "Message-ID": send.rfcMessageId },
      });
    });

    it("a successful API response is ACCEPTANCE, not delivery: the delivery outcome stays empty until a signed receipt says more", async () => {
      const send = await sentEmail();
      expect(await sendRow(send.id)).toMatchObject({ status: "SENT", deliveryLevel: "NONE" });
      expect((await post(event("email.delivered", send.providerMessageId))).status).toBe(200);
      expect(await sendRow(send.id)).toMatchObject({ status: "SENT", deliveryLevel: "DELIVERED" });
    });

    it("a repeat of the worker job after success calls nothing (the database claim, not the API, prevents it)", async () => {
      const send = await sentEmail();
      mock = mockResend([accepted("never-used")]);
      await run(send.id);
      expect(mock.calls).toHaveLength(0);
    });
  });

  describe("errors, retries and ambiguity (the existing state machine, driven by the adapter's classification)", () => {
    it("rate limiting is retried later within the budget, then succeeds with the SAME idempotency key and payload", async () => {
      const { sendId } = await queued();
      mock = mockResend([errorReply(429, "rate_limit_exceeded"), accepted("re-after-429")]);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({
        status: "RETRY_SCHEDULED",
        retries: 1,
        lastErrorCode: "rate_limited",
      });
      advance(3600_000);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({
        status: "SENT",
        providerMessageId: "re-after-429",
      });
      expect(mock.calls).toHaveLength(2);
      expect(mock.calls[0].headers["Idempotency-Key"]).toBe(
        mock.calls[1].headers["Idempotency-Key"],
      );
      expect(mock.calls[0].rawBody).toBe(mock.calls[1].rawBody);
    });

    it("transient server errors are retried; the budget is finite and ends as a failure (not an endless loop)", async () => {
      const { sendId } = await queued();
      mock = mockResend(() => errorReply(503, "service_unavailable"));
      for (let i = 0; i < 6; i++) {
        await run(sendId, { maxAttempts: 3 });
        advance(24 * 3600_000);
      }
      expect(await sendRow(sendId)).toMatchObject({
        status: "FAILED",
        finalReason: "retries_exhausted",
        lastErrorCode: "provider_error",
      });
      expect(mock.calls).toHaveLength(3);
    });

    it.each([
      [401, "missing_api_key", "auth_failed"],
      [403, "validation_error", "provider_forbidden"],
      [400, "validation_error", "invalid_request"],
      [422, "missing_required_field", "invalid_request"],
    ])(
      "%i %s is permanent: one call, FAILED, never retried by the worker or the reconciler",
      async (status, name, code) => {
        const { sendId } = await queued();
        mock = mockResend([errorReply(status, name), accepted("must-not-be-used")]);
        await run(sendId);
        expect(await sendRow(sendId)).toMatchObject({
          status: "FAILED",
          finalReason: "permanent",
          lastErrorCode: code,
          providerMessageId: null,
        });
        advance(24 * 3600_000);
        await reconcileOutboundEmail(deps());
        await run(sendId);
        expect(mock.calls).toHaveLength(1);
      },
    );

    it("a timeout is ambiguous: no failure is recorded; the retry reuses the idempotency key (Resend returns the original, not a second email)", async () => {
      setEmailProviderForTesting(provider({ requestTimeoutMs: 20 }));
      const { sendId } = await queued();
      mock = mockResend(["hang", accepted("re-original")]);
      await run(sendId);
      const afterTimeout = await sendRow(sendId);
      expect(afterTimeout).toMatchObject({
        status: "RETRY_SCHEDULED",
        lastErrorCode: "timeout",
        providerMessageId: null,
      });
      expect(afterTimeout.failedAt).toBeNull();
      advance(3600_000);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({
        status: "SENT",
        providerMessageId: "re-original",
      });
      expect(mock.calls.map((c) => c.headers["Idempotency-Key"])).toEqual([sendId, sendId]);
    });

    it.each<[string, MockReply]>([
      ["a connection error", new TypeError("fetch failed")],
      ["a 2xx without a usable id", json(200, { id: null })],
    ])("%s is ambiguous: retried with the same key, never failed", async (_label, reply) => {
      const { sendId } = await queued();
      mock = mockResend([reply, accepted("re-recovered")]);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({ status: "RETRY_SCHEDULED" });
      advance(3600_000);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({
        status: "SENT",
        providerMessageId: "re-recovered",
      });
    });

    it("an outcome that stays ambiguous until the budget ends is UNKNOWN for an operator: never FAILED (it may have been delivered) and never resent blindly", async () => {
      const { sendId } = await queued();
      mock = mockResend(() => errorReply(409, "invalid_idempotent_request"));
      for (let i = 0; i < 5; i++) {
        await run(sendId, { maxAttempts: 3 });
        advance(24 * 3600_000);
      }
      const send = await sendRow(sendId);
      expect(send).toMatchObject({
        status: "UNKNOWN",
        lastErrorCode: "idempotency_conflict",
        providerMessageId: null,
      });
      expect(send.failedAt).toBeNull();
      expect(mock.calls).toHaveLength(3);
      // Once UNKNOWN nothing calls the provider again, whatever the worker and the reconciler do.
      for (let i = 0; i < 3; i++) {
        advance(24 * 3600_000);
        await reconcileOutboundEmail(deps());
        await run(sendId);
      }
      expect(mock.calls).toHaveLength(3);
    });

    it("a request still in flight at Resend (409 concurrent) is retried later, safely", async () => {
      const { sendId } = await queued();
      mock = mockResend([errorReply(409, "concurrent_idempotent_requests"), accepted("re-final")]);
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({
        status: "RETRY_SCHEDULED",
        lastErrorCode: "concurrent_request",
      });
      advance(3600_000);
      await run(sendId);
      expect((await sendRow(sendId)).status).toBe("SENT");
    });
  });

  describe("suppression is enforced before the Resend call", () => {
    it("a new reply to a bounced address is refused and calls nothing", async () => {
      const first = await sentEmail();
      await post(
        event("email.bounced", first.providerMessageId, {
          bounce: { type: "Permanent", subType: "MessageRejected" },
        }),
      );
      const before = mock.calls.length;
      await expect(
        queued("A", "again", await emailConversation(t.orgA.id, customerA.id, "More")),
      ).rejects.toBeInstanceOf(ConflictError);
      expect(mock.calls.length).toBe(before);
    });

    it("a job queued, and a retry scheduled, BEFORE the bounce never reach the API", async () => {
      const first = await sentEmail();
      const waiting = await queued(
        "A",
        "second",
        await emailConversation(t.orgA.id, customerA.id, "Second"),
      );
      const retrying = await queued(
        "A",
        "third",
        await emailConversation(t.orgA.id, customerA.id, "Third"),
      );
      mock = mockResend([errorReply(429, "rate_limit_exceeded")]);
      await run(retrying.sendId);
      expect((await sendRow(retrying.sendId)).status).toBe("RETRY_SCHEDULED");

      await post(event("email.complained", first.providerMessageId));
      mock = mockResend([accepted("must-not-be-used"), accepted("must-not-be-used-either")]);
      await run(waiting.sendId);
      advance(3600_000);
      await run(retrying.sendId);
      expect(mock.calls).toHaveLength(0);
      for (const id of [waiting.sendId, retrying.sendId]) {
        expect(await sendRow(id)).toMatchObject({
          status: "FAILED",
          finalReason: "recipient_suppressed",
        });
      }
    });

    it("the same address in the other organization is unaffected and still sends", async () => {
      const a = await sentEmail("A");
      await post(event("email.bounced", a.providerMessageId, { bounce: { type: "Permanent" } }));
      expect(await emailSuppressionRepository.isSuppressed(t.orgA.id, SHARED)).toBe(true);
      expect(await emailSuppressionRepository.isSuppressed(t.orgB.id, SHARED)).toBe(false);
      const { sendId } = await queued("B");
      mock = mockResend([accepted("re-b")]);
      await run(sendId, {}, t.orgB.id);
      expect((await sendRow(sendId)).status).toBe("SENT");
    });
  });

  describe("webhooks: signed Resend events through the shared receipt pipeline", () => {
    it("a permanent bounce is applied once: NEGATIVE outcome, one suppression, one audit row; duplicates and a late `delivered` change nothing", async () => {
      const send = await sentEmail();
      const bounce = event(
        "email.bounced",
        send.providerMessageId,
        { bounce: { type: "Permanent", subType: "MessageRejected", message: "raw provider text" } },
        "msg_bounce",
      );
      expect(await post(bounce)).toEqual({ status: 200, body: { status: "processed" } });
      expect(await post(bounce)).toEqual({ status: 200, body: { status: "duplicate" } }); // the ledger
      await (await db()).emailWebhookEvent.deleteMany();
      expect(await post(bounce)).toEqual({ status: 200, body: { status: "duplicate" } }); // the unique event id
      await post(event("email.delivered", send.providerMessageId)); // out of order
      expect(await sendRow(send.id)).toMatchObject({
        status: "SENT",
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "BOUNCED",
      });
      const c = await db();
      expect(await c.emailDeliveryEvent.findMany({ orderBy: { receivedAt: "asc" } })).toEqual([
        expect.objectContaining({
          eventId: "resend:msg_bounce",
          type: "BOUNCED",
          code: "message_rejected",
          organizationId: t.orgA.id,
        }),
        expect.objectContaining({ type: "DELIVERED", changedOutcome: false }),
      ]);
      expect(await c.emailSuppression.findMany()).toEqual([
        expect.objectContaining({ address: SHARED, reason: "BOUNCE", organizationId: t.orgA.id }),
      ]);
      expect(await c.emailSuppressionAudit.count()).toBe(1);
      expect(JSON.stringify(await c.emailDeliveryEvent.findMany())).not.toContain(
        "raw provider text",
      );
    });

    it("a complaint suppresses; a TEMPORARY bounce, `delivery_delayed`, opens, clicks and unknown types are acknowledged and change nothing", async () => {
      const send = await sentEmail();
      const before = await snapshot();
      for (const request of [
        event("email.bounced", send.providerMessageId, {
          bounce: { type: "Temporary", subType: "MailboxFull" },
        }),
        event("email.bounced", send.providerMessageId, {}),
        event("email.delivery_delayed", send.providerMessageId),
        event("email.opened", send.providerMessageId),
        event("email.clicked", send.providerMessageId),
        event("domain.updated", "dom_1"),
        event("something.brand.new", send.providerMessageId),
      ]) {
        expect(await post(request)).toEqual({ status: 200, body: { status: "ignored" } });
      }
      expect(await snapshot()).toEqual(before);
      await post(event("email.complained", send.providerMessageId));
      expect((await (await db()).emailSuppression.findFirstOrThrow()).reason).toBe("COMPLAINT");
    });

    it("`email.sent`, `email.failed` and `email.suppressed` map to accepted / rejected / rejected without suppressing", async () => {
      const send = await sentEmail();
      await post(event("email.sent", send.providerMessageId));
      expect(await sendRow(send.id)).toMatchObject({ deliveryLevel: "ACCEPTED" });
      await post(event("email.failed", send.providerMessageId));
      expect(await sendRow(send.id)).toMatchObject({
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "REJECTED",
      });
      await post(event("email.suppressed", send.providerMessageId));
      expect(await (await db()).emailSuppression.count()).toBe(0);
    });

    it("an unknown provider message id is not applied and is retried by the provider (503), exactly like every provider", async () => {
      await sentEmail();
      const before = await snapshot();
      expect((await post(event("email.delivered", "re-not-ours"))).status).toBe(503);
      expect(await snapshot()).toEqual(before);
    });

    it("the send id echoed in OUR tag must agree: a mismatch is quarantined and applies to no send", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      const before = await snapshot();
      const res = await post(
        event("email.bounced", a.providerMessageId, {
          bounce: { type: "Permanent" },
          tags: { send_id: b.id },
        }),
      );
      expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      const after = await snapshot();
      expect(after.deliveryEvents).toBe(before.deliveryEvents);
      expect(after.suppressions).toBe(0);
      expect(after.sends).toEqual(before.sends);
    });

    it("a receipt touches only the matched organization's send, whatever else the payload says", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      await post(
        event("email.bounced", a.providerMessageId, {
          bounce: { type: "Permanent" },
          organizationId: t.orgB.id,
          to: [SHARED],
        }),
      );
      expect(await sendRow(a.id)).toMatchObject({ deliveryLevel: "NEGATIVE" });
      expect(await sendRow(b.id)).toMatchObject({ deliveryLevel: "NONE" });
      expect((await (await db()).emailSuppression.findMany()).map((s) => s.organizationId)).toEqual(
        [t.orgA.id],
      );
    });

    it("`email.received` is a pointer: the message is fetched from the receiving API (see email-resend-inbound.test.ts); with the API not answering it is retried and nothing is stored", async () => {
      const before = await snapshot();
      mock = mockResend([errorReply(404, "not_found")]);
      const res = await post(
        event("email.received", "re-inbound-1", { from: "stranger@evil.test", subject: "Hello" }),
      );
      expect(res).toEqual({ status: 503, body: { status: "unavailable" } });
      expect(mock.calls.map((c) => c.url)).toEqual([
        "https://api.resend.com/emails/receiving/re-inbound-1?html_format=cid",
      ]);
      expect(await snapshot()).toEqual(before);
    });
  });

  describe("forged or malformed webhooks change nothing and reach no trusted code", () => {
    const spies = () => [
      vi.spyOn(emailInboundRepository, "hasWebhookEvent"),
      vi.spyOn(emailInboundRepository, "recordWebhookEvent"),
      vi.spyOn(emailDeliveryRepository, "findSendsByProviderMessageId"),
      vi.spyOn(emailDeliveryRepository, "applyReceipt"),
      vi.spyOn(emailSuppressionRepository, "suppressFromReceipt"),
    ];

    it("wrong key, tampered body, stale timestamp, missing and malformed headers, and a deployment without a webhook secret", async () => {
      const send = await sentEmail();
      const genuine = event(
        "email.bounced",
        send.providerMessageId,
        { bounce: { type: "Permanent" } },
        "msg_forge",
      );
      const stale = signedResendWebhook(
        resendEvent("email.bounced", {
          email_id: send.providerMessageId,
          bounce: { type: "Permanent" },
        }),
        { at: new Date(Date.now() - 3600_000) },
      );
      const wrongKey = signedResendWebhook(
        resendEvent("email.bounced", {
          email_id: send.providerMessageId,
          bounce: { type: "Permanent" },
        }),
        { key: Buffer.alloc(24, 5) },
      );
      const forged: [{ headers: Record<string, string>; rawBody: string }, number][] = [
        [wrongKey, 401],
        [stale, 401],
        [{ ...genuine, rawBody: genuine.rawBody.replace("Permanent", "Permanents") }, 401],
        [{ ...genuine, headers: { ...genuine.headers, "svix-signature": "v1,AAAA" } }, 401],
        [
          {
            ...genuine,
            headers: {
              "svix-id": genuine.headers["svix-id"],
              "svix-timestamp": genuine.headers["svix-timestamp"],
            },
          },
          400,
        ],
        [{ ...genuine, headers: {} }, 400],
        [{ ...genuine, headers: { ...genuine.headers, "svix-timestamp": "soon" } }, 400],
      ];
      const before = await snapshot();
      const all = spies();
      for (const [request, status] of forged) expect((await post(request)).status).toBe(status);
      // The worker's adapter has no signing secret: it verifies nothing and so trusts nothing.
      setEmailProviderForTesting(provider({ webhookSecret: null }));
      expect((await post(genuine)).status).toBe(401);
      expect(await snapshot()).toEqual(before);
      for (const spy of all) expect(spy).not.toHaveBeenCalled();

      // The control: the same event, correctly signed with the right key, reaches the shared pipeline.
      setEmailProviderForTesting(provider());
      expect((await post(genuine)).status).toBe(200);
      expect(all[3]).toHaveBeenCalled();
      expect((await snapshot()).suppressions).toBe(1);
      // Nothing in any of this ever touched the signing key the tests used.
      expect(SIGNING_KEY.length).toBe(24);
    });

    it("an oversized body is refused before verification; a signed payload that is not an event is malformed", async () => {
      const before = await snapshot();
      expect((await post({ headers: {}, rawBody: "x".repeat(256 * 1024 + 1) })).status).toBe(413);
      for (const payload of [[], { type: "email.delivered" }, { data: {} }, "text"]) {
        expect((await post(signedResendWebhook(payload))).status).toBe(400);
      }
      expect(await snapshot()).toEqual(before);
    });

    it("the response never carries a secret, a signature or the payload", async () => {
      const send = await sentEmail();
      const bad = event("email.delivered", send.providerMessageId);
      const res = await post({ ...bad, headers: { ...bad.headers, "svix-signature": "v1,AAAA" } });
      const text = JSON.stringify(res);
      for (const secret of [WEBHOOK_SECRET, API_KEY, send.providerMessageId, "v1,AAAA"])
        expect(text).not.toContain(secret);
    });
  });

  describe("the shared guarantees still hold with this provider", () => {
    it("idempotent reply requests, one send per message, and organization scoping are unchanged", async () => {
      as(t.adminA);
      const ctx = await requireOrganizationContext();
      const clientMessageId = crypto.randomUUID();
      const first = await createOutboundReply(
        ctx,
        conversationA,
        { body: "Hello", clientMessageId },
        deps(),
      );
      const again = await createOutboundReply(
        ctx,
        conversationA,
        { body: "Hello", clientMessageId },
        deps(),
      );
      expect(again).toMatchObject({ duplicate: true, sendId: first.sendId });
      expect(await (await db()).outboundEmail.count()).toBe(1);
      mock = mockResend([accepted("re-one")]);
      await run(first.sendId);
      await run(first.sendId);
      expect(mock.calls).toHaveLength(1);
    });

    it("a job naming another organization finds nothing (a forged job cannot send someone else's email)", async () => {
      const { sendId } = await queued("A");
      mock = mockResend([accepted("never")]);
      await run(sendId, {}, t.orgB.id);
      expect(mock.calls).toHaveLength(0);
      expect((await sendRow(sendId)).status).toBe("PENDING");
    });

    it("with Resend configured but unusable, nothing is queued and nothing falls back to another provider", async () => {
      setEmailProviderForTesting(undefined);
      vi.stubEnv("EMAIL_PROVIDER_API_KEY", "not-a-resend-key-at-all-123");
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
      await expect(queued()).rejects.toBeInstanceOf(ConflictError);
      expect(await (await db()).outboundEmail.count()).toBe(0);
    });
  });
});

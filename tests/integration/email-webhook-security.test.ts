import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as inboundRoute } from "@/app/api/email/inbound/route";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  createOutboundReply,
  processEmailSendJob,
  type OutboundDeps,
} from "@/server/email/outbound";
import { emailDeliveryRepository } from "@/server/repositories/email-delivery";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { emailSuppressionRepository } from "@/server/repositories/email-suppression";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import { as, seedCustomer, setupTenants } from "../helpers/tenants";

vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

const DOMAIN = "mail.platform.test";

/**
 * Webhook security (Phase D): a notification that fails verification can never mutate anything trusted, whatever it claims.
 * Every rejected request is checked against a snapshot of every table a delivery receipt, a suppression or the replay ledger
 * could touch. The same requests, correctly signed, DO apply (the control): the tests are not passing because nothing works.
 */
describeDb("webhook security: unverified notifications change nothing", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let provider: FakeEmailProvider;
  const SECRET = "webhook-secret-for-tests";
  const db = async () => (await import("@/db/client")).getDb();
  const clock = new Date("2026-10-14T12:00:00Z");
  const deps = (): OutboundDeps => ({
    now: () => clock,
    random: () => 0.5,
    sendTimeoutMs: 50,
    leaseMs: 60_000,
  });

  async function sentEmail() {
    as(t.adminA);
    const ctx = await requireOrganizationContext();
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
    const { sendId } = await createOutboundReply(
      ctx,
      conversation.id,
      { body: "Shipped." },
      deps(),
    );
    await processEmailSendJob(
      {
        kind: "email-send",
        executionId: `email-send-${sendId}-0`,
        organizationId: t.orgA.id,
        sendId,
      },
      deps(),
    );
    const send = await (await db()).outboundEmail.findUniqueOrThrow({ where: { id: sendId } });
    expect(send.status).toBe("SENT");
    return { ...send, providerMessageId: send.providerMessageId! };
  }

  /** Everything an unverified notification could have written. */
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

  const body = (providerMessageId: string, event: "bounced" | "complained", id = "evt-1") => ({
    type: "delivery" as const,
    id,
    providerMessageId,
    event,
    code: null,
  });
  const sign = (secret: string, timestamp: string, rawBody: string) =>
    createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");

  beforeEach(async () => {
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "fake");
    const { resetServerEnvForTesting } = await import("@/lib/env");
    resetServerEnvForTesting();
    await resetDatabase();
    t = await setupTenants();
    provider = new FakeEmailProvider(SECRET);
    setEmailProviderForTesting(provider);
    setAutomationQueueForTesting(new RecordingQueue());
    await emailSettingsRepository.create({
      organizationId: t.orgA.id,
      localPart: "help-a",
      supportAddress: `help-a@${DOMAIN}`,
      fromName: "Support",
    });
    await emailSettingsRepository.setStatus(t.orgA.id, "ACTIVE", null);
    await emailSettingsRepository.setEnabled(t.orgA.id, true);
  });

  afterEach(() => {
    setEmailProviderForTesting(undefined);
    setAutomationQueueForTesting(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await disconnectDatabase();
  });

  describe("a bounce or a complaint that fails verification", () => {
    const nowSeconds = () => String(Math.floor(Date.now() / 1000));

    it.each(["bounced", "complained"] as const)(
      "a correctly signed %s applies (the control)",
      async (event) => {
        const send = await sentEmail();
        const res = await handleInboundWebhook(
          provider.signedWebhook(body(send.providerMessageId, event)),
        );
        expect(res).toEqual({ status: 200, body: { status: "processed" } });
        const s = await snapshot();
        expect(s.deliveryEvents).toBe(1);
        expect(s.suppressions).toBe(1);
      },
    );

    const variants: [
      string,
      (send: { providerMessageId: string }) => { headers: Record<string, string>; rawBody: string },
      number,
    ][] = [
      [
        "a signature made with another secret",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          const ts = nowSeconds();
          return {
            headers: {
              "x-fake-timestamp": ts,
              "x-fake-signature": sign("another-secret", ts, raw),
            },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "an empty-secret signature",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          const ts = nowSeconds();
          return {
            headers: { "x-fake-timestamp": ts, "x-fake-signature": sign("", ts, raw) },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "a signature of the right length but wrong bytes",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          return {
            headers: { "x-fake-timestamp": nowSeconds(), "x-fake-signature": "ab".repeat(32) },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "a truncated signature",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          const ts = nowSeconds();
          return {
            headers: {
              "x-fake-timestamp": ts,
              "x-fake-signature": sign(SECRET, ts, raw).slice(0, 40),
            },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "a signature that is not hex",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          return {
            headers: { "x-fake-timestamp": nowSeconds(), "x-fake-signature": "zz".repeat(32) },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "a valid signature over a different body (the body was altered)",
        (send) => {
          const signed = JSON.stringify(body(send.providerMessageId, "complained"));
          const ts = nowSeconds();
          return {
            headers: { "x-fake-timestamp": ts, "x-fake-signature": sign(SECRET, ts, signed) },
            rawBody: JSON.stringify(body(send.providerMessageId, "bounced")),
          };
        },
        401,
      ],
      [
        "a valid signature with a different timestamp",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          const ts = nowSeconds();
          return {
            headers: {
              "x-fake-timestamp": String(Number(ts) + 1),
              "x-fake-signature": sign(SECRET, ts, raw),
            },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "a correct but STALE signature (a captured request replayed later)",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          const ts = String(Math.floor(Date.now() / 1000) - 3600);
          return {
            headers: { "x-fake-timestamp": ts, "x-fake-signature": sign(SECRET, ts, raw) },
            rawBody: raw,
          };
        },
        401,
      ],
      [
        "no signature header",
        (send) => ({
          headers: { "x-fake-timestamp": nowSeconds() },
          rawBody: JSON.stringify(body(send.providerMessageId, "bounced")),
        }),
        400,
      ],
      [
        "no timestamp header",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          return { headers: { "x-fake-signature": sign(SECRET, nowSeconds(), raw) }, rawBody: raw };
        },
        400,
      ],
      [
        "no headers at all",
        (send) => ({
          headers: {},
          rawBody: JSON.stringify(body(send.providerMessageId, "bounced")),
        }),
        400,
      ],
      [
        "a non-numeric timestamp",
        (send) => {
          const raw = JSON.stringify(body(send.providerMessageId, "bounced"));
          return {
            headers: {
              "x-fake-timestamp": "yesterday",
              "x-fake-signature": sign(SECRET, "yesterday", raw),
            },
            rawBody: raw,
          };
        },
        400,
      ],
    ];

    it.each(variants)("%s is rejected and changes nothing", async (_label, make, status) => {
      const send = await sentEmail();
      const before = await snapshot();
      const res = await handleInboundWebhook(make(send));
      expect(res.status).toBe(status);
      expect(["unauthorized", "malformed"]).toContain(res.body.status);
      expect(await snapshot()).toEqual(before);
    });

    it("a rejected request leaves the replay key free: the genuine notification still applies afterwards", async () => {
      const send = await sentEmail();
      const genuine = provider.signedWebhook(body(send.providerMessageId, "bounced", "evt-77"));
      const forged = {
        ...genuine,
        headers: { ...genuine.headers, "x-fake-signature": "cd".repeat(32) },
      };
      expect((await handleInboundWebhook(forged)).status).toBe(401);
      expect((await snapshot()).ledger).toBe(0);
      expect((await handleInboundWebhook(genuine)).status).toBe(200);
      expect((await snapshot()).suppressions).toBe(1);
    });

    it("an oversized body is refused before any verification or state", async () => {
      const send = await sentEmail();
      const before = await snapshot();
      const res = await handleInboundWebhook({ headers: {}, rawBody: "x".repeat(256 * 1024 + 1) });
      expect(res.status).toBe(413);
      expect(await snapshot()).toEqual(before);
      void send;
    });
  });

  describe("verification comes first (nothing trusted is even read before it passes)", () => {
    /** Every function that reads or writes receipt, suppression, ledger or message state on the webhook path. */
    const spies = () => [
      vi.spyOn(emailInboundRepository, "hasWebhookEvent"),
      vi.spyOn(emailInboundRepository, "recordWebhookEvent"),
      vi.spyOn(emailDeliveryRepository, "findSendsByProviderMessageId"),
      vi.spyOn(emailDeliveryRepository, "applyReceipt"),
      vi.spyOn(emailSuppressionRepository, "suppressFromReceipt"),
      vi.spyOn(provider, "fetchInboundEmail"),
    ];

    it("a forged or stale notification reaches none of them; the genuine one reaches them", async () => {
      const send = await sentEmail();
      const genuine = provider.signedWebhook(body(send.providerMessageId, "bounced"));
      const stale = provider.signedWebhook(
        body(send.providerMessageId, "bounced", "evt-old"),
        new Date(Date.now() - 3600_000),
      );
      const inbound = provider.signedWebhook({ type: "inbound", id: "in-1", ref: "ref-x" });
      const forged = [
        { ...genuine, headers: { ...genuine.headers, "x-fake-signature": "00".repeat(32) } },
        { ...inbound, headers: { ...inbound.headers, "x-fake-signature": "11".repeat(32) } },
        stale,
        { headers: {}, rawBody: genuine.rawBody },
      ];
      const all = spies();
      for (const request of forged) {
        expect([400, 401]).toContain((await handleInboundWebhook(request)).status);
      }
      for (const spy of all) expect(spy).not.toHaveBeenCalled();

      expect((await handleInboundWebhook(genuine)).status).toBe(200);
      expect(all[0]).toHaveBeenCalled(); // the control: the same path does read state once verification passes
      expect(all[3]).toHaveBeenCalled();
      expect(all[4]).toHaveBeenCalled();
    });
  });

  describe("through the real route", () => {
    const post = (headers: Record<string, string>, rawBody: string) =>
      inboundRoute(
        new Request("http://localhost/api/email/inbound", {
          method: "POST",
          headers,
          body: rawBody,
        }),
        { params: Promise.resolve({}) } as never,
      );

    it("an unsigned or forged request gets 4xx and changes nothing; the signed one is processed", async () => {
      const send = await sentEmail();
      const before = await snapshot();
      const genuine = provider.signedWebhook(body(send.providerMessageId, "bounced"));
      expect((await post({}, genuine.rawBody)).status).toBe(400);
      expect(
        (await post({ ...genuine.headers, "x-fake-signature": "00".repeat(32) }, genuine.rawBody))
          .status,
      ).toBe(401);
      expect(await snapshot()).toEqual(before);
      expect((await post(genuine.headers, genuine.rawBody)).status).toBe(200);
      expect((await snapshot()).suppressions).toBe(1);
    });

    it("an oversized body, a lying Content-Length and a stale replay are refused by the route and change nothing", async () => {
      const send = await sentEmail();
      const before = await snapshot();
      const genuine = provider.signedWebhook(body(send.providerMessageId, "complained"));
      expect((await post(genuine.headers, "x".repeat(256 * 1024 + 1))).status).toBe(413);
      expect(
        (
          await post(
            { ...genuine.headers, "content-length": String(256 * 1024 + 1) },
            genuine.rawBody,
          )
        ).status,
      ).toBe(413);
      const stale = provider.signedWebhook(
        body(send.providerMessageId, "complained", "evt-stale"),
        new Date(Date.now() - 3600_000),
      );
      expect((await post(stale.headers, stale.rawBody)).status).toBe(401);
      expect(await snapshot()).toEqual(before);
    });

    it("the route never answers with a secret, a signature or a payload field", async () => {
      const send = await sentEmail();
      const genuine = provider.signedWebhook(body(send.providerMessageId, "bounced"));
      const res = await post(
        { ...genuine.headers, "x-fake-signature": "00".repeat(32) },
        genuine.rawBody,
      );
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(send.providerMessageId);
      expect(text).not.toContain("00".repeat(32));
    });
  });

  describe("email not configured on this deployment", () => {
    it("the endpoint does not exist (404) even for a correctly signed notification, and nothing changes", async () => {
      const send = await sentEmail();
      const signed = provider.signedWebhook(body(send.providerMessageId, "bounced"));
      const before = await snapshot();
      setEmailProviderForTesting(undefined);
      vi.stubEnv("EMAIL_PROVIDER", "");
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
      const res = await handleInboundWebhook(signed);
      expect(res).toEqual({ status: 404, body: { status: "not_found" } });
      expect(await snapshot()).toEqual(before);
    });
  });
});

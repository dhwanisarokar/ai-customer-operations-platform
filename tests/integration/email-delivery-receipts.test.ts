import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { toDeliveryDto } from "@/server/email/delivery-state";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  createOutboundReply,
  processEmailSendJob,
  type OutboundDeps,
} from "@/server/email/outbound";
import { metrics } from "@/server/observability/metrics";
import { inboxChannel } from "@/server/realtime/channels";
import type { RealtimeEvent } from "@/server/realtime/events";
import { subscribeRealtime } from "@/server/realtime/publisher";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { outboundEmailRepository } from "@/server/repositories/outbound-email";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import { as, seedCustomer, setupTenants } from "../helpers/tenants";

vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

const DOMAIN = "mail.platform.test";
const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb("delivery receipts: persistence, correlation and outcome (fake provider)", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let provider: FakeEmailProvider;
  let conversationA: string;
  let conversationB: string;
  const db = async () => (await import("@/db/client")).getDb();
  const clock = new Date("2026-10-14T12:00:00Z");
  const deps = (): OutboundDeps => ({
    now: () => clock,
    random: () => 0.5,
    sendTimeoutMs: 50,
    leaseMs: 60_000,
  });

  async function enableEmail(organizationId: string, address: string) {
    await emailSettingsRepository.create({
      organizationId,
      localPart: address.split("@")[0],
      supportAddress: address,
      fromName: "Support",
    });
    await emailSettingsRepository.setStatus(organizationId, "ACTIVE", null);
    await emailSettingsRepository.setEnabled(organizationId, true);
  }
  async function emailConversation(organizationId: string, customerId: string) {
    return (
      await (
        await db()
      ).conversation.create({
        data: {
          organizationId,
          customerId,
          subject: "Order help",
          channel: "EMAIL",
          lastMessageAt: new Date(),
        },
      })
    ).id;
  }

  /** A real reply, delivered by the (fake) provider: returns the SENT send with its provider message id. */
  async function sentEmail(owner: "A" | "B" = "A") {
    as(owner === "A" ? t.adminA : t.ownerB);
    const ctx = await requireOrganizationContext();
    const org = owner === "A" ? t.orgA.id : t.orgB.id;
    const { sendId } = await createOutboundReply(
      ctx,
      owner === "A" ? conversationA : conversationB,
      { body: "Your order shipped." },
      deps(),
    );
    await processEmailSendJob(
      {
        kind: "email-send",
        executionId: `email-send-${sendId}-0`,
        organizationId: org,
        sendId,
      },
      deps(),
    );
    const send = await (await db()).outboundEmail.findUniqueOrThrow({ where: { id: sendId } });
    expect(send.status).toBe("SENT");
    return { ...send, providerMessageId: send.providerMessageId! };
  }

  type Kind = "accepted" | "delivered" | "bounced" | "rejected" | "complained" | "failed";
  /** A correctly signed delivery notification, as the provider would post it. */
  function receipt(
    id: string,
    providerMessageId: string,
    event: Kind,
    extra: Record<string, unknown> = {},
    at?: Date,
  ) {
    return provider.signedWebhook(
      { type: "delivery", id, providerMessageId, event, code: null, ...extra } as never,
      at,
    );
  }
  const post = (request: { headers: Record<string, string>; rawBody: string }) =>
    handleInboundWebhook(request);
  const events = async () =>
    (await db()).emailDeliveryEvent.findMany({ orderBy: { receivedAt: "asc" } });
  const sendRow = async (id: string) =>
    (await db()).outboundEmail.findUniqueOrThrow({ where: { id } });
  const ledger = async () => (await db()).emailWebhookEvent.count();

  beforeEach(async () => {
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "fake");
    const { resetServerEnvForTesting } = await import("@/lib/env");
    resetServerEnvForTesting();
    await resetDatabase();
    t = await setupTenants();
    provider = new FakeEmailProvider("receipt-secret");
    setEmailProviderForTesting(provider);
    setAutomationQueueForTesting(new RecordingQueue());
    await enableEmail(t.orgA.id, `help-a@${DOMAIN}`);
    await enableEmail(t.orgB.id, `help-b@${DOMAIN}`);
    const customerA = await seedCustomer(t.orgA.id, { firstName: "Eve", email: "eve@a.test" });
    const customerB = await seedCustomer(t.orgB.id, { firstName: "Bob", email: "bob@b.test" });
    conversationA = await emailConversation(t.orgA.id, customerA.id);
    conversationB = await emailConversation(t.orgB.id, customerB.id);
    metrics.reset();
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

  describe("a valid receipt", () => {
    it("is stored against the matched send, keeps SENT as acceptance and records the delivery separately", async () => {
      const send = await sentEmail();
      const when = new Date("2026-10-14T12:00:07.000Z");
      const res = await post(
        receipt("evt-1", send.providerMessageId, "delivered", {
          code: "smtp_250",
          occurredAt: when.toISOString(),
        }),
      );
      expect(res).toEqual({ status: 200, body: { status: "processed" } });

      const stored = await events();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        organizationId: t.orgA.id,
        outboundEmailId: send.id,
        eventId: "fake:evt-1",
        providerMessageId: send.providerMessageId,
        type: "DELIVERED",
        code: "smtp_250",
        changedOutcome: true,
      });
      expect(stored[0].occurredAt).toEqual(when);

      const after = await sendRow(send.id);
      expect(after).toMatchObject({
        status: "SENT",
        attempts: send.attempts,
        retries: send.retries,
        providerMessageId: send.providerMessageId,
        deliveryLevel: "DELIVERED",
        deliveryNegative: null,
        complained: false,
      });
      expect(after.deliveryUpdatedAt).not.toBeNull();
      expect(await ledger()).toBe(1);
      expect(metrics.total("email_delivery_receipt_total", { result: "applied" })).toBe(1);
    });

    it("shows staff 'delivered' next to the unchanged accepted state", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "delivered"));
      const [row] = await outboundEmailRepository.deliveryForMessages(t.orgA.id, conversationA, [
        send.messageId,
      ]);
      const dto = toDeliveryDto(row);
      expect(dto.state).toBe("accepted");
      expect(dto.receipt).toMatchObject({ outcome: "delivered", complained: false });
      expect(dto.receipt?.at).toBeInstanceOf(Date);
    });

    it("maps the fake's older 'failed' event to a rejection", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "failed", { code: "policy" }));
      expect((await events())[0]).toMatchObject({ type: "REJECTED", code: "policy" });
      expect(await sendRow(send.id)).toMatchObject({
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "REJECTED",
        status: "SENT",
      });
    });

    it("an 'accepted' receipt is stored but adds nothing visible beyond the provider acceptance", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "accepted"));
      expect(await sendRow(send.id)).toMatchObject({ deliveryLevel: "ACCEPTED" });
      const [row] = await outboundEmailRepository.deliveryForMessages(t.orgA.id, conversationA, [
        send.messageId,
      ]);
      expect(toDeliveryDto(row).receipt).toBeNull();
    });

    it("publishes a realtime hint only when the outcome changed", async () => {
      const send = await sentEmail();
      const seen: RealtimeEvent[] = [];
      const off = subscribeRealtime(inboxChannel(t.orgA.id), (e) => seen.push(e));
      await post(receipt("evt-1", send.providerMessageId, "bounced"));
      await tick();
      expect(seen).toHaveLength(1);
      await post(receipt("evt-2", send.providerMessageId, "delivered")); // late: no change
      await tick();
      off();
      expect(seen).toHaveLength(1);
    });
  });

  describe("duplicates and replays", () => {
    it("a replayed notification is acknowledged without work", async () => {
      const send = await sentEmail();
      const request = receipt("evt-1", send.providerMessageId, "delivered");
      expect((await post(request)).body.status).toBe("processed");
      expect(await post(request)).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(await events()).toHaveLength(1);
    });

    it("the same provider event is never stored twice even after the replay ledger was purged", async () => {
      const send = await sentEmail();
      expect((await post(receipt("evt-1", send.providerMessageId, "delivered"))).status).toBe(200);
      await (await db()).emailWebhookEvent.deleteMany();
      const again = await post(receipt("evt-1", send.providerMessageId, "delivered"));
      expect(again).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(await events()).toHaveLength(1);
    });

    it("two identical notifications at the same moment store one event", async () => {
      const send = await sentEmail();
      const request = receipt("evt-1", send.providerMessageId, "delivered");
      const results = await Promise.all([post(request), post(request), post(request)]);
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(await events()).toHaveLength(1);
      expect((await sendRow(send.id)).deliveryLevel).toBe("DELIVERED");
    });

    it("a different event with the same effect is kept for audit but changes nothing", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "delivered"));
      const updatedAt = (await sendRow(send.id)).deliveryUpdatedAt;
      await post(receipt("evt-2", send.providerMessageId, "delivered"));
      const stored = await events();
      expect(stored.map((e) => e.changedOutcome)).toEqual([true, false]);
      expect((await sendRow(send.id)).deliveryUpdatedAt).toEqual(updatedAt);
    });
  });

  describe("ordering", () => {
    it("delivered then bounced ends bounced", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "delivered"));
      await post(receipt("evt-2", send.providerMessageId, "bounced", { code: "mailbox_full" }));
      expect(await sendRow(send.id)).toMatchObject({
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "BOUNCED",
      });
    });

    it("bounced then a LATE delivered stays bounced, and the late event is still stored", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "bounced"));
      // Its own timestamp is older than the bounce: the clock is never used to order events.
      await post(
        receipt(
          "evt-2",
          send.providerMessageId,
          "delivered",
          { occurredAt: "2026-10-14T11:00:00.000Z" },
          new Date(),
        ),
      );
      expect(await sendRow(send.id)).toMatchObject({
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "BOUNCED",
      });
      const stored = await events();
      expect(stored.map((e) => [e.type, e.changedOutcome])).toEqual([
        ["BOUNCED", true],
        ["DELIVERED", false],
      ]);
    });

    it("every arrival order gives the same outcome", async () => {
      const kinds: Kind[] = ["accepted", "delivered", "complained", "bounced"];
      const orders = [
        kinds,
        [...kinds].reverse(),
        ["bounced", "accepted", "complained", "delivered"] as Kind[],
      ];
      const outcomes = [];
      for (const order of orders) {
        await resetDatabase();
        t = await setupTenants();
        await enableEmail(t.orgA.id, `help-a@${DOMAIN}`);
        const customer = await seedCustomer(t.orgA.id, { firstName: "Eve", email: "eve@a.test" });
        conversationA = await emailConversation(t.orgA.id, customer.id);
        const send = await sentEmail();
        for (const [i, kind] of order.entries()) {
          await post(receipt(`o-${i}`, send.providerMessageId, kind));
        }
        const final = await sendRow(send.id);
        outcomes.push([final.deliveryLevel, final.deliveryNegative, final.complained]);
      }
      expect(new Set(outcomes.map((o) => JSON.stringify(o))).size).toBe(1);
      expect(outcomes[0]).toEqual(["NEGATIVE", "BOUNCED", true]);
    });

    it("concurrent receipts of different kinds do not lose an update", async () => {
      const send = await sentEmail();
      await Promise.all([
        post(receipt("c-1", send.providerMessageId, "delivered")),
        post(receipt("c-2", send.providerMessageId, "complained")),
        post(receipt("c-3", send.providerMessageId, "bounced")),
        post(receipt("c-4", send.providerMessageId, "accepted")),
      ]);
      expect(await events()).toHaveLength(4);
      expect(await sendRow(send.id)).toMatchObject({
        deliveryLevel: "NEGATIVE",
        deliveryNegative: "BOUNCED",
        complained: true,
      });
    });
  });

  describe("correlation and tenant isolation", () => {
    it("a receipt for an unknown provider message id changes nothing and asks the provider to retry", async () => {
      await sentEmail();
      const res = await post(receipt("evt-1", "fake-does-not-exist", "delivered"));
      expect(res).toEqual({ status: 503, body: { status: "unmatched" } });
      expect(await events()).toHaveLength(0);
      expect(await ledger()).toBe(0);
      expect(metrics.total("email_delivery_receipt_total", { result: "unmatched" })).toBe(1);
    });

    it("a receipt that outran the commit of the provider id is applied when the provider retries it", async () => {
      const send = await sentEmail();
      const early = receipt("evt-1", "fake-late-id", "delivered");
      expect((await post(early)).status).toBe(503);
      await (
        await db()
      ).outboundEmail.update({
        where: { id: send.id },
        data: { providerMessageId: "fake-late-id" },
      });
      expect(await post(early)).toEqual({ status: 200, body: { status: "processed" } });
      expect((await sendRow(send.id)).deliveryLevel).toBe("DELIVERED");
    });

    it("only the matched send is touched, and its organization is its own", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      await post(receipt("evt-1", a.providerMessageId, "bounced"));
      expect(await sendRow(a.id)).toMatchObject({ deliveryLevel: "NEGATIVE" });
      expect(await sendRow(b.id)).toMatchObject({ deliveryLevel: "NONE", deliveryUpdatedAt: null });
      expect((await events())[0].organizationId).toBe(t.orgA.id);
    });

    it("an organization named in the payload is ignored", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      const res = await post(
        receipt("evt-1", a.providerMessageId, "delivered", {
          organizationId: t.orgB.id,
          outboundEmailId: b.id,
        }),
      );
      expect(res.status).toBe(200);
      expect((await events())[0]).toMatchObject({
        organizationId: t.orgA.id,
        outboundEmailId: a.id,
      });
      expect((await sendRow(b.id)).deliveryLevel).toBe("NONE");
    });

    it("a receipt echoing another send's id for this provider message is quarantined, not applied", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      const res = await post(receipt("evt-1", a.providerMessageId, "bounced", { sendId: b.id }));
      expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      expect(await events()).toHaveLength(0);
      expect((await sendRow(a.id)).deliveryLevel).toBe("NONE");
      expect((await sendRow(b.id)).deliveryLevel).toBe("NONE");
      expect((await (await db()).emailWebhookEvent.findFirstOrThrow()).reason).toBe(
        "receipt_mismatch",
      );
      expect(
        metrics.total("email_delivery_receipt_total", { result: "quarantined_mismatch" }),
      ).toBe(1);
    });

    it("a provider message id shared by two sends is quarantined as ambiguous", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      await (
        await db()
      ).outboundEmail.update({
        where: { id: b.id },
        data: { providerMessageId: a.providerMessageId },
      });
      const res = await post(receipt("evt-1", a.providerMessageId, "delivered"));
      expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      expect(await events()).toHaveLength(0);
      expect((await sendRow(a.id)).deliveryLevel).toBe("NONE");
      expect((await sendRow(b.id)).deliveryLevel).toBe("NONE");
    });

    it("the database refuses an event for a send of another organization", async () => {
      const a = await sentEmail("A");
      await expect(
        (await db()).emailDeliveryEvent.create({
          data: {
            organizationId: t.orgB.id,
            outboundEmailId: a.id,
            eventId: "fake:x",
            providerMessageId: a.providerMessageId,
            type: "DELIVERED",
            occurredAt: new Date(),
            changedOutcome: true,
          },
        }),
      ).rejects.toThrow();
    });
  });

  describe("authentication and limits", () => {
    it("rejects a bad signature without touching anything", async () => {
      const send = await sentEmail();
      const request = receipt("evt-1", send.providerMessageId, "delivered");
      const res = await post({
        ...request,
        headers: { ...request.headers, "x-fake-signature": "00".repeat(32) },
      });
      expect(res.status).toBe(401);
      expect(await events()).toHaveLength(0);
      expect((await sendRow(send.id)).deliveryLevel).toBe("NONE");
      expect(await ledger()).toBe(0);
    });

    it("rejects a body that was changed after signing (the signature covers the bytes)", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      const request = receipt("evt-1", a.providerMessageId, "delivered");
      const res = await post({
        ...request,
        rawBody: request.rawBody.replace(a.providerMessageId, b.providerMessageId),
      });
      expect(res.status).toBe(401);
      expect(await events()).toHaveLength(0);
    });

    it("rejects a stale signed request (a captured notification cannot be replayed later)", async () => {
      const send = await sentEmail();
      const old = new Date(Date.now() - 3600_000);
      const res = await post(receipt("evt-1", send.providerMessageId, "delivered", {}, old));
      expect(res.status).toBe(401);
      expect(await events()).toHaveLength(0);
    });

    it("rejects an oversized notification before anything is read", async () => {
      const res = await post({ headers: {}, rawBody: "x".repeat(256 * 1024 + 1) });
      expect(res.status).toBe(413);
    });

    it("a malformed receipt (a code that is not a machine code) is refused", async () => {
      const send = await sentEmail();
      const res = await post(
        receipt("evt-1", send.providerMessageId, "bounced", { code: "Mailbox Full!" }),
      );
      expect(res.status).toBe(400);
      expect(await events()).toHaveLength(0);
    });
  });

  describe("the send state machine is untouched", () => {
    it("a send that is not SENT (no provider id yet) is unmatched and unchanged", async () => {
      as(t.adminA);
      const ctx = await requireOrganizationContext();
      const { sendId } = await createOutboundReply(
        ctx,
        conversationA,
        { body: "Still queued" },
        deps(),
      );
      const before = await sendRow(sendId);
      expect((await post(receipt("evt-1", "fake-x", "bounced"))).status).toBe(503);
      expect(await sendRow(sendId)).toEqual(before);
    });

    it("a receipt never changes status, attempts, retries or the lease of any send", async () => {
      const send = await sentEmail();
      for (const [i, kind] of (["accepted", "bounced", "delivered"] as Kind[]).entries()) {
        await post(receipt(`s-${i}`, send.providerMessageId, kind));
      }
      const after = await sendRow(send.id);
      expect(after).toMatchObject({
        status: send.status,
        attempts: send.attempts,
        retries: send.retries,
        leaseUntil: send.leaseUntil,
        sentAt: send.sentAt,
        providerMessageId: send.providerMessageId,
        finalReason: send.finalReason,
      });
    });
  });
});

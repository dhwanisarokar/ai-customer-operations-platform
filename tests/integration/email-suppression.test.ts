import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { FakeEmailProvider, NO_SENDING_GUARANTEES } from "@/server/email/fake-provider";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  SUPPRESSED_MESSAGE,
  createOutboundReply,
  processEmailSendJob,
  reconcileOutboundEmail,
  type OutboundDeps,
} from "@/server/email/outbound";
import { liftSuppression, listSuppressions } from "@/server/email/suppression";
import { ConflictError, ForbiddenError, NotFoundError } from "@/server/errors";
import { metrics } from "@/server/observability/metrics";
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
const SHARED = "shared@customer.test";

describeDb("email suppression: automatic, enforced at both boundaries, lifted by admins", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let provider: FakeEmailProvider;
  let customerA: { id: string };
  let customerB: { id: string };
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
  async function emailConversation(organizationId: string, customerId: string, subject = "Help") {
    return (
      await (
        await db()
      ).conversation.create({
        data: { organizationId, customerId, subject, channel: "EMAIL", lastMessageAt: new Date() },
      })
    ).id;
  }
  const ctxOf = async (user: Parameters<typeof as>[0]) => {
    as(user);
    return requireOrganizationContext();
  };

  /** A reply that is queued but NOT yet delivered. */
  async function queued(owner: "A" | "B" = "A", body = "Your order shipped.", cid?: string) {
    const ctx = await ctxOf(owner === "A" ? t.adminA : t.ownerB);
    return createOutboundReply(
      ctx,
      cid ?? (owner === "A" ? conversationA : conversationB),
      { body },
      deps(),
    );
  }
  const job = (sendId: string, organizationId = t.orgA.id) => ({
    kind: "email-send" as const,
    executionId: `email-send-${sendId}-0`,
    organizationId,
    sendId,
  });
  const run = (sendId: string, organizationId = t.orgA.id) =>
    processEmailSendJob(job(sendId, organizationId), deps());
  const sendRow = async (id: string) =>
    (await db()).outboundEmail.findUniqueOrThrow({ where: { id } });
  /** A reply, delivered by the fake provider, with the provider message id receipts refer to. */
  async function sentEmail(owner: "A" | "B" = "A", cid?: string) {
    const { sendId } = await queued(owner, "Your order shipped.", cid);
    await run(sendId, owner === "A" ? t.orgA.id : t.orgB.id);
    const send = await sendRow(sendId);
    expect(send.status).toBe("SENT");
    return { ...send, providerMessageId: send.providerMessageId! };
  }

  type Kind = "accepted" | "delivered" | "bounced" | "rejected" | "complained";
  const receipt = (
    id: string,
    providerMessageId: string,
    event: Kind,
    code: string | null = null,
  ) => provider.signedWebhook({ type: "delivery", id, providerMessageId, event, code });
  const post = (request: { headers: Record<string, string>; rawBody: string }) =>
    handleInboundWebhook(request);
  const suppressions = async (organizationId?: string) =>
    (await db()).emailSuppression.findMany({
      where: organizationId ? { organizationId } : {},
      orderBy: { createdAt: "asc" },
    });
  const audits = async () =>
    (await db()).emailSuppressionAudit.findMany({ orderBy: { createdAt: "asc" } });
  const messageCount = async () => (await db()).message.count();
  const sendCount = async () => (await db()).outboundEmail.count();

  beforeEach(async () => {
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "fake");
    const { resetServerEnvForTesting } = await import("@/lib/env");
    resetServerEnvForTesting();
    await resetDatabase();
    t = await setupTenants();
    provider = new FakeEmailProvider("suppression-secret");
    setEmailProviderForTesting(provider);
    setAutomationQueueForTesting(new RecordingQueue());
    await enableEmail(t.orgA.id, `help-a@${DOMAIN}`);
    await enableEmail(t.orgB.id, `help-b@${DOMAIN}`);
    // The SAME mailbox is a customer of both organizations.
    customerA = await seedCustomer(t.orgA.id, { firstName: "Eve", email: SHARED });
    customerB = await seedCustomer(t.orgB.id, { firstName: "Eve", email: SHARED });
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

  describe("automatic suppression from receipts", () => {
    it("a permanent bounce suppresses the recipient, normalized, with an audit row", async () => {
      const send = await sentEmail();
      expect(
        (await post(receipt("evt-1", send.providerMessageId, "bounced", "mailbox_full"))).status,
      ).toBe(200);
      expect(await suppressions()).toEqual([
        expect.objectContaining({
          organizationId: t.orgA.id,
          address: SHARED,
          reason: "BOUNCE",
          outboundEmailId: send.id,
          eventId: "fake:evt-1",
        }),
      ]);
      expect(await audits()).toEqual([
        expect.objectContaining({
          organizationId: t.orgA.id,
          address: SHARED,
          action: "suppressed",
          reason: "BOUNCE",
          eventId: "fake:evt-1",
          actorUserId: null,
          note: null,
        }),
      ]);
      expect(metrics.total("email_suppression_total", { action: "created" })).toBe(1);
    });

    it("a spam complaint suppresses the recipient", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "complained"));
      expect(await suppressions()).toEqual([
        expect.objectContaining({ address: SHARED, reason: "COMPLAINT" }),
      ]);
    });

    it.each(["accepted", "delivered", "rejected"] as const)(
      "a %s receipt does not suppress anyone",
      async (kind) => {
        const send = await sentEmail();
        await post(receipt("evt-1", send.providerMessageId, kind));
        expect(await suppressions()).toHaveLength(0);
        expect(await audits()).toHaveLength(0);
      },
    );

    it("a transient provider failure (a retried send) does not suppress anyone", async () => {
      const { sendId } = await queued();
      provider.failNextSend({ retryable: true, code: "rate_limited" });
      await run(sendId);
      expect((await sendRow(sendId)).status).toBe("RETRY_SCHEDULED");
      provider.failNextSend({ retryable: false, code: "invalid_recipient" });
      await processEmailSendJob(job(sendId), {
        ...deps(),
        now: () => new Date(clock.getTime() + 3600_000),
      });
      expect((await sendRow(sendId)).status).toBe("FAILED");
      // A refusal at send time is not a receipt about the mailbox: nothing is suppressed.
      expect(await suppressions()).toHaveLength(0);
    });

    it("duplicate notifications create one suppression and one audit row", async () => {
      const send = await sentEmail();
      const request = receipt("evt-1", send.providerMessageId, "bounced");
      await post(request);
      await post(request); // replayed (ledger)
      await (await db()).emailWebhookEvent.deleteMany();
      await post(request); // replayed after the ledger was purged (unique event id)
      expect(await suppressions()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it("concurrent duplicates and a concurrent complaint still leave exactly one suppression and one audit row", async () => {
      const send = await sentEmail();
      const bounce = receipt("evt-1", send.providerMessageId, "bounced");
      await Promise.all([
        post(bounce),
        post(bounce),
        post(bounce),
        post(receipt("evt-2", send.providerMessageId, "complained")),
      ]);
      expect(await suppressions()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it("out of order: delivered before or after a bounce, and a late complaint, keep one suppression", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "delivered"));
      expect(await suppressions()).toHaveLength(0);
      await post(receipt("evt-2", send.providerMessageId, "bounced"));
      await post(receipt("evt-3", send.providerMessageId, "delivered"));
      await post(receipt("evt-4", send.providerMessageId, "complained"));
      const rows = await suppressions();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ reason: "BOUNCE", eventId: "fake:evt-2" }); // the first reason stays
      expect(await audits()).toHaveLength(1);
    });

    it("a quarantined or unmatched receipt suppresses nobody", async () => {
      const a = await sentEmail("A");
      await post(receipt("evt-1", "fake-unknown-id", "bounced"));
      const echoed = provider.signedWebhook({
        type: "delivery",
        id: "evt-2",
        providerMessageId: a.providerMessageId,
        sendId: "0b0f3d5e-5c1e-4a53-9a39-0a3c2f0f6a11",
        event: "bounced",
        code: null,
      });
      await post(echoed);
      expect(await suppressions()).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });
  });

  describe("new replies", () => {
    it("are refused for a suppressed address with a clear, non-sensitive error and write nothing", async () => {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "bounced"));
      const messages = await messageCount();
      const sends = await sendCount();
      const error = await queued().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictError);
      expect((error as ConflictError).message).toBe(SUPPRESSED_MESSAGE);
      expect((error as ConflictError).message).not.toMatch(
        /shared@|customer\.test|bounce|complain/i,
      );
      expect(await messageCount()).toBe(messages);
      expect(await sendCount()).toBe(sends);
      expect(metrics.total("email_suppression_total", { action: "blocked_reply" })).toBe(1);
    });

    it("an idempotent repeat of an earlier request is still answered with the original", async () => {
      const ctx = await ctxOf(t.adminA);
      const clientMessageId = crypto.randomUUID();
      const first = await createOutboundReply(
        ctx,
        conversationA,
        { body: "Hello Eve", clientMessageId },
        deps(),
      );
      await run(first.sendId);
      const sent = await sendRow(first.sendId);
      await post(receipt("evt-1", sent.providerMessageId!, "complained"));
      const again = await createOutboundReply(
        ctx,
        conversationA,
        { body: "Hello Eve", clientMessageId },
        deps(),
      );
      expect(again).toMatchObject({ duplicate: true, sendId: first.sendId });
    });

    it("an address that is not suppressed is unaffected", async () => {
      await expect(queued()).resolves.toMatchObject({ duplicate: false });
    });
  });

  describe("queued sends", () => {
    it("a job queued before the bounce is stopped immediately before the provider and fails definitively", async () => {
      const first = await sentEmail();
      const waiting = await queued(
        "A",
        "Second reply",
        await emailConversation(t.orgA.id, customerA.id, "Second"),
      );
      await post(receipt("evt-1", first.providerMessageId, "bounced"));
      const callsBefore = provider.sendCalls;
      await run(waiting.sendId);
      expect(provider.sendCalls).toBe(callsBefore);
      expect(provider.sent).toHaveLength(1);
      expect(await sendRow(waiting.sendId)).toMatchObject({
        status: "FAILED",
        finalReason: "recipient_suppressed",
        lastErrorCode: "recipient_suppressed",
        providerMessageId: null,
        sentAt: null,
        attempts: 1,
        retries: 0,
      });
      expect(metrics.total("email_suppression_total", { action: "blocked_send" })).toBe(1);
      // Nothing resends it later.
      await reconcileOutboundEmail(deps());
      await run(waiting.sendId);
      expect(provider.sendCalls).toBe(callsBefore);
    });

    it("a retry scheduled before the bounce is stopped too", async () => {
      const first = await sentEmail();
      const retrying = await queued(
        "A",
        "Second reply",
        await emailConversation(t.orgA.id, customerA.id, "Second"),
      );
      provider.failNextSend({ retryable: true, code: "rate_limited" });
      await run(retrying.sendId);
      expect((await sendRow(retrying.sendId)).status).toBe("RETRY_SCHEDULED");
      await post(receipt("evt-1", first.providerMessageId, "complained"));
      const callsBefore = provider.sendCalls;
      await processEmailSendJob(job(retrying.sendId), {
        ...deps(),
        now: () => new Date(clock.getTime() + 3600_000),
      });
      expect(provider.sendCalls).toBe(callsBefore);
      expect(await sendRow(retrying.sendId)).toMatchObject({
        status: "FAILED",
        finalReason: "recipient_suppressed",
      });
    });

    it("a send that is already UNKNOWN is not touched by a later suppression", async () => {
      provider.sending = NO_SENDING_GUARANTEES;
      const { sendId } = await queued();
      provider.ambiguousNextSend({ delivered: true });
      await run(sendId);
      const before = await sendRow(sendId);
      expect(before.status).toBe("UNKNOWN");
      // The address becomes suppressed through another send's receipt.
      await emailSuppressionRepository.suppressFromReceipt(
        {
          organizationId: t.orgA.id,
          address: SHARED,
          reason: "BOUNCE",
          outboundEmailId: sendId,
          eventId: "fake:manual",
        },
        await db(),
      );
      const callsBefore = provider.sendCalls;
      await run(sendId);
      await reconcileOutboundEmail({
        ...deps(),
        now: () => new Date(clock.getTime() + 24 * 3600_000),
      });
      expect(await sendRow(sendId)).toEqual(before);
      expect(provider.sendCalls).toBe(callsBefore);
    });

    it("without a suppression everything is delivered exactly as before", async () => {
      const { sendId } = await queued();
      await run(sendId);
      expect(await sendRow(sendId)).toMatchObject({ status: "SENT", attempts: 1, retries: 0 });
      expect(provider.sent).toHaveLength(1);
    });

    it("fails closed: when the suppression list cannot be read, nothing is sent", async () => {
      const { sendId } = await queued();
      vi.spyOn(emailSuppressionRepository, "isSuppressed").mockRejectedValueOnce(
        new Error("db down"),
      );
      await run(sendId);
      expect(provider.sendCalls).toBe(0);
      expect((await sendRow(sendId)).status).toBe("PROCESSING"); // recovery resolves it like any claim without a call
      expect(metrics.total("email_outbound_total", { result: "suppression_check_failed" })).toBe(1);
    });
  });

  describe("concurrency", () => {
    it("receipts and send attempts racing: every send is either handed to the provider or failed as suppressed, never both", async () => {
      const first = await sentEmail();
      const sends = [];
      for (let i = 0; i < 6; i++) {
        sends.push(
          await queued(
            "A",
            `Reply ${i}`,
            await emailConversation(t.orgA.id, customerA.id, `S${i}`),
          ),
        );
      }
      await Promise.all([
        post(receipt("evt-1", first.providerMessageId, "bounced")),
        ...sends.map((s) => run(s.sendId)),
        post(receipt("evt-1", first.providerMessageId, "bounced")),
      ]);
      const rows = await Promise.all(sends.map((s) => sendRow(s.sendId)));
      const delivered = rows.filter((r) => r.status === "SENT");
      const stopped = rows.filter((r) => r.status === "FAILED");
      expect(delivered.length + stopped.length).toBe(6);
      for (const r of stopped) expect(r.finalReason).toBe("recipient_suppressed");
      // The provider received exactly the sends that were recorded as sent (plus the first one), and nothing else.
      expect(provider.sent).toHaveLength(1 + delivered.length);
      expect(await suppressions()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
      // Once the suppression is committed, nothing more gets through.
      const late = await sentEmail(
        "A",
        await emailConversation(t.orgA.id, customerA.id, "Late"),
      ).catch(() => null);
      expect(late).toBeNull();
    });
  });

  describe("organization isolation", () => {
    it("the same address in two organizations is two independent entries", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      await post(receipt("evt-a", a.providerMessageId, "bounced"));
      expect(await emailSuppressionRepository.isSuppressed(t.orgA.id, SHARED)).toBe(true);
      expect(await emailSuppressionRepository.isSuppressed(t.orgB.id, SHARED)).toBe(false);

      // B can still email the address; A cannot.
      await expect(
        queued("B", "Hi", await emailConversation(t.orgB.id, customerB.id, "More")),
      ).resolves.toBeTruthy();
      await expect(queued("A")).rejects.toBeInstanceOf(ConflictError);

      await post(receipt("evt-b", b.providerMessageId, "complained"));
      expect((await suppressions(t.orgB.id))[0]).toMatchObject({ reason: "COMPLAINT" });
      expect(await suppressions()).toHaveLength(2);
    });

    it("each organization sees and lifts only its own entries", async () => {
      const a = await sentEmail("A");
      const b = await sentEmail("B");
      await post(receipt("evt-a", a.providerMessageId, "bounced"));
      await post(receipt("evt-b", b.providerMessageId, "bounced"));
      const [entryA] = await suppressions(t.orgA.id);
      const [entryB] = await suppressions(t.orgB.id);

      expect((await listSuppressions(await ctxOf(t.adminA))).map((s) => s.id)).toEqual([entryA.id]);
      expect((await listSuppressions(await ctxOf(t.ownerB))).map((s) => s.id)).toEqual([entryB.id]);

      // Org A's administrator cannot lift org B's entry: it simply does not exist for them.
      await expect(
        liftSuppression(await ctxOf(t.adminA), entryB.id, {
          reason: "Trying another organization",
        }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(await suppressions(t.orgB.id)).toHaveLength(1);
      expect(await audits()).toHaveLength(2); // only the two automatic ones
    });

    it("the database refuses an address that is not normalized", async () => {
      await expect(
        (await db()).emailSuppression.create({
          data: { organizationId: t.orgA.id, address: "Upper@Case.test", reason: "BOUNCE" },
        }),
      ).rejects.toThrow();
    });
  });

  describe("lifting a suppression", () => {
    async function suppressed() {
      const send = await sentEmail();
      await post(receipt("evt-1", send.providerMessageId, "bounced"));
      return (await suppressions(t.orgA.id))[0];
    }

    it("an administrator lifts it with a reason; who, when and why are audited, and replies work again", async () => {
      const entry = await suppressed();
      const admin = await ctxOf(t.adminA);
      const before = Date.now();
      await liftSuppression(admin, entry.id, {
        reason: "  The customer confirmed a new mailbox.  ",
      });
      expect(await suppressions()).toHaveLength(0);
      const lifted = (await audits()).find((a) => a.action === "lifted")!;
      expect(lifted).toMatchObject({
        organizationId: t.orgA.id,
        address: SHARED,
        reason: "BOUNCE",
        actorUserId: t.adminA.id,
        note: "The customer confirmed a new mailbox.",
        eventId: null,
      });
      expect(lifted.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(await audits()).toHaveLength(2);
      await expect(queued()).resolves.toMatchObject({ duplicate: false });
    });

    it("an owner may lift too; a plain member may not, and nothing changes", async () => {
      const entry = await suppressed();
      await expect(
        liftSuppression(await ctxOf(t.memberA), entry.id, { reason: "I would like to email them" }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listSuppressions(await ctxOf(t.memberA))).rejects.toBeInstanceOf(ForbiddenError);
      expect(await suppressions()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
      await liftSuppression(await ctxOf(t.ownerA), entry.id, {
        reason: "Owner decision after a call",
      });
      expect(await suppressions()).toHaveLength(0);
    });

    it("lifting twice (even at once) removes it once and writes one audit row", async () => {
      const entry = await suppressed();
      const admin = await ctxOf(t.adminA);
      const results = await Promise.allSettled([
        liftSuppression(admin, entry.id, { reason: "First administrator, valid reason" }),
        liftSuppression(admin, entry.id, { reason: "Second administrator, valid reason" }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        results.filter((r) => r.status === "rejected" && r.reason instanceof NotFoundError),
      ).toHaveLength(1);
      expect((await audits()).filter((a) => a.action === "lifted")).toHaveLength(1);
    });

    it("an unknown id is not found", async () => {
      await expect(
        liftSuppression(await ctxOf(t.adminA), crypto.randomUUID(), {
          reason: "No such address here",
        }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("the audit trail cannot be written without a person and a reason (database rule)", async () => {
      await expect(
        (await db()).emailSuppressionAudit.create({
          data: {
            organizationId: t.orgA.id,
            address: SHARED,
            action: "lifted",
            reason: "BOUNCE",
            actorUserId: t.adminA.id,
            note: "short",
          },
        }),
      ).rejects.toThrow();
      await expect(
        (await db()).emailSuppressionAudit.create({
          data: {
            organizationId: t.orgA.id,
            address: SHARED,
            action: "lifted",
            reason: "BOUNCE",
            note: "A long enough reason",
          },
        }),
      ).rejects.toThrow();
    });

    it("a new bounce after a lift suppresses the address again", async () => {
      const entry = await suppressed();
      await liftSuppression(await ctxOf(t.adminA), entry.id, {
        reason: "Mailbox was repaired, per customer",
      });
      const again = await sentEmail();
      await post(receipt("evt-2", again.providerMessageId, "bounced"));
      expect(await suppressions()).toHaveLength(1);
      expect((await audits()).map((a) => a.action)).toEqual(["suppressed", "lifted", "suppressed"]);
    });

    it("lifting never resends or changes a send that already failed as suppressed", async () => {
      const first = await sentEmail();
      const waiting = await queued(
        "A",
        "Second reply",
        await emailConversation(t.orgA.id, customerA.id, "Second"),
      );
      await post(receipt("evt-1", first.providerMessageId, "bounced"));
      await run(waiting.sendId);
      const failed = await sendRow(waiting.sendId);
      const [entry] = await suppressions();
      await liftSuppression(await ctxOf(t.adminA), entry.id, {
        reason: "Customer confirmed the mailbox",
      });
      const callsBefore = provider.sendCalls;
      await reconcileOutboundEmail(deps());
      await run(waiting.sendId);
      expect(await sendRow(waiting.sendId)).toEqual(failed);
      expect(provider.sendCalls).toBe(callsBefore);
    });
  });
});

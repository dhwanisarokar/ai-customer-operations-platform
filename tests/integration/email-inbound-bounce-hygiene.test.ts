import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { ingestInboundEmail } from "@/server/email/inbound";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  createOutboundReply,
  processEmailSendJob,
  type OutboundDeps,
} from "@/server/email/outbound";
import type { InboundSignals, NormalizedInboundEmail } from "@/server/email/provider";
import { metrics } from "@/server/observability/metrics";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { auth } from "../helpers/email-auth";
import { sampleInbound } from "../helpers/email-provider-contract";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import { as, seedCustomer, setupTenants } from "../helpers/tenants";

vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

const DOMAIN = "mail.platform.test";
const ADDRESS_A = `help-a@${DOMAIN}`;
const ADDRESS_B = `help-b@${DOMAIN}`;
let counter = 0;

describeDb(
  "inbound bounce hygiene: automated mail and failure notices never touch conversations or sends",
  () => {
    let t: Awaited<ReturnType<typeof setupTenants>>;
    let provider: FakeEmailProvider;
    let conversationA: string;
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

    /** An inbound email as the adapter would hand it over, addressed to org A. */
    function mail(over: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail {
      counter += 1;
      return sampleInbound({
        providerMessageId: `pm-${counter}`,
        messageId: `<m${counter}@customer.test>`,
        from: "eve@customer.test",
        fromName: "Eve",
        deliveredTo: [ADDRESS_A],
        to: [ADDRESS_A],
        subject: "Help with my order",
        text: "My order has not arrived.",
        ...over,
      });
    }
    const deliver = (email: NormalizedInboundEmail) =>
      handleInboundWebhook(provider.receive(email).webhook);

    /** A real reply, delivered by the fake provider: the send a bounce notice would be about. */
    async function sentEmail() {
      as(t.adminA);
      const ctx = await requireOrganizationContext();
      const { sendId } = await createOutboundReply(
        ctx,
        conversationA,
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

    /** Everything an unwanted inbound message could have written. */
    const snapshot = async () => {
      const c = await db();
      return {
        customers: await c.customer.count(),
        conversations: await c.conversation.count(),
        messages: await c.message.count(),
        emailMessages: await c.emailMessage.count(),
        held: await c.emailHeldMessage.count(),
        events: await c.conversationEvent.count(),
        deliveryEvents: await c.emailDeliveryEvent.count(),
        suppressions: await c.emailSuppression.count(),
        suppressionAudits: await c.emailSuppressionAudit.count(),
        sends: await c.outboundEmail.findMany({ orderBy: { id: "asc" } }),
      };
    };
    const ledgerReasons = async () =>
      (await (await db()).emailWebhookEvent.findMany()).map(
        (row) => `${row.outcome}:${row.reason}`,
      );

    beforeEach(async () => {
      vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
      vi.stubEnv("EMAIL_PROVIDER", "fake");
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
      await resetDatabase();
      t = await setupTenants();
      provider = new FakeEmailProvider("hygiene-secret");
      setEmailProviderForTesting(provider);
      setAutomationQueueForTesting(new RecordingQueue());
      await enableEmail(t.orgA.id, ADDRESS_A);
      await enableEmail(t.orgB.id, ADDRESS_B);
      const customer = await seedCustomer(t.orgA.id, {
        firstName: "Eve",
        email: "eve@customer.test",
      });
      conversationA = (
        await (
          await db()
        ).conversation.create({
          data: {
            organizationId: t.orgA.id,
            customerId: customer.id,
            subject: "Order help",
            channel: "EMAIL",
            lastMessageAt: new Date(),
          },
        })
      ).id;
      as(t.adminA);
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

    describe("genuine customer mail is unaffected", () => {
      it("still creates a conversation, with or without signals", async () => {
        const plain = await deliver(mail({ from: "ann@customer.test", signals: undefined }));
        expect(plain.body.status).toBe("processed");
        const signalled = await deliver(
          mail({
            from: "bob@customer.test",
            signals: {
              autoSubmitted: ["no"],
              precedence: ["first-class"],
              listHeaders: false,
              envelopeFrom: "bob@customer.test",
              reportType: null,
            },
          }),
        );
        expect(signalled.body.status).toBe("processed");
        const s = await snapshot();
        expect(s.customers).toBe(3); // Eve (seeded) + Ann + Bob
        expect(s.messages).toBe(2);
      });

      it("a reply to our email still threads into its conversation", async () => {
        const send = await sentEmail();
        const before = await snapshot();
        const res = await deliver(
          mail({ inReplyTo: send.rfcMessageId, references: [send.rfcMessageId], text: "Thanks!" }),
        );
        expect(res.body.status).toBe("processed");
        const after = await snapshot();
        expect(after.conversations).toBe(before.conversations);
        expect(after.messages).toBe(before.messages + 1);
      });

      it("an absent envelope sender or absent headers do not make a message human or automated: it is processed as before", async () => {
        const res = await deliver(
          mail({
            signals: {
              autoSubmitted: [],
              precedence: [],
              listHeaders: false,
              envelopeFrom: null,
              reportType: null,
            },
          }),
        );
        expect(res.body.status).toBe("processed");
      });
    });

    describe("automated responses create nothing", () => {
      const base = {
        autoSubmitted: [],
        precedence: [],
        listHeaders: false,
        envelopeFrom: null,
        reportType: null,
      };
      it.each([
        ["Auto-Submitted: auto-replied", { autoSubmitted: ["auto-replied"] }],
        ["Auto-Submitted: auto-generated", { autoSubmitted: ["auto-generated"] }],
        [
          "Auto-Submitted: AUTO-REPLIED (vacation) with a parameter",
          { autoSubmitted: ["AUTO-REPLIED (vacation); x=y"] },
        ],
        ["a conflicting Auto-Submitted pair", { autoSubmitted: ["no", "auto-notified"] }],
        ["Precedence: bulk", { precedence: ["bulk"] }],
        ["Precedence: junk", { precedence: ["junk"] }],
        ["Precedence: list", { precedence: ["list"] }],
        ["List-Id present", { listHeaders: true }],
        ["an empty envelope sender", { envelopeFrom: "" }],
        ["a null reverse path <>", { envelopeFrom: "<>" }],
        ["a read receipt report", { reportType: "disposition-notification" }],
      ] as [string, Partial<InboundSignals>][])(
        "%s is ignored as automated",
        async (_label, signals) => {
          const before = await snapshot();
          const res = await deliver(mail({ signals: { ...base, ...signals } }));
          expect(res.body.status).toBe("ignored");
          expect(await ledgerReasons()).toEqual(["IGNORED:automated"]);
          expect(await snapshot()).toEqual(before);
        },
      );

      it("an auto-reply to OUR email (with our Message-ID) does not land in the conversation", async () => {
        const send = await sentEmail();
        const before = await snapshot();
        const res = await deliver(
          mail({
            from: "eve@customer.test",
            inReplyTo: send.rfcMessageId,
            references: [send.rfcMessageId],
            text: "I am out of office until Monday.",
            signals: { ...base, autoSubmitted: ["auto-replied"], envelopeFrom: "" },
          }),
        );
        expect(res.body.status).toBe("ignored");
        expect(await snapshot()).toEqual(before);
      });

      it("malformed signal values prove nothing: the message is processed as ordinary", async () => {
        const res = await deliver(
          mail({
            signals: {
              ...base,
              autoSubmitted: ["", "!!!"],
              precedence: ["a b c"],
              reportType: "???",
            },
          }),
        );
        expect(res.body.status).toBe("processed");
      });

      it("a malformed signals object makes the whole message malformed (nothing stored); even the fake refuses to hand it out", async () => {
        const before = await snapshot();
        const bad = mail({ signals: { ...base, organizationId: t.orgB.id } as never });
        expect(await ingestInboundEmail(bad)).toEqual([
          { status: "ignored", reason: "malformed_message" },
        ]);
        await expect(deliver(bad)).rejects.toThrow();
        expect(await snapshot()).toEqual(before);
      });

      it("the adapter's own automated verdict still wins over missing signals", async () => {
        const before = await snapshot();
        const res = await deliver(mail({ automated: true, signals: undefined }));
        expect(res.body.status).toBe("ignored");
        expect(await snapshot()).toEqual(before);
      });
    });

    describe("failure notices are dropped as such", () => {
      it.each([
        ["MAILER-DAEMON", { from: "mailer-daemon@mail.example.test" }],
        ["postmaster", { from: "postmaster@mail.example.test" }],
        [
          "a delivery-status report from an ordinary-looking sender",
          {
            signals: {
              autoSubmitted: [],
              precedence: [],
              listHeaders: false,
              envelopeFrom: "",
              reportType: "delivery-status",
            },
          },
        ],
      ] as [string, Partial<NormalizedInboundEmail>][])(
        "%s creates no conversation, customer or message",
        async (_label, patch) => {
          const before = await snapshot();
          const res = await deliver(mail({ ...patch, senderAuth: auth.none }));
          expect(res.body.status).toBe("ignored");
          expect(await ledgerReasons()).toEqual(["IGNORED:delivery_failure_notice"]);
          expect(await snapshot()).toEqual(before);
          expect(metrics.total("email_inbound_automated_total", { kind: "suspected_bounce" })).toBe(
            1,
          );
        },
      );

      it("a bounce does not create a customer for the mail system or hold anything for review", async () => {
        await deliver(mail({ from: "mailer-daemon@mail.example.test", senderAuth: auth.none }));
        const s = await snapshot();
        expect(s.customers).toBe(1);
        expect(s.held).toBe(0);
      });

      it("duplicates of the same notice are acknowledged and still store nothing", async () => {
        const email = mail({ from: "mailer-daemon@mail.example.test" });
        const { webhook } = provider.receive(email);
        const before = await snapshot();
        expect((await handleInboundWebhook(webhook)).body.status).toBe("ignored");
        expect((await handleInboundWebhook(webhook)).body.status).toBe("duplicate");
        expect(await snapshot()).toEqual(before);
      });

      it("the log and the metrics carry codes only, never an address or the message text", async () => {
        await deliver(
          mail({
            from: "mailer-daemon@secret-host.example.test",
            subject: "Undeliverable: Top secret subject",
            text: "Top secret body, failing recipient private.person@customer.test",
          }),
        );
        const dump = JSON.stringify(metrics.snapshot());
        expect(dump).not.toMatch(/secret|private\.person|mailer-daemon|customer\.test/i);
      });
    });

    describe("a bounce email can never change an outbound send", () => {
      /** A notice that names OUR Message-ID and recipient exactly as a genuine one would. */
      const notice = (send: { rfcMessageId: string }, over: Partial<NormalizedInboundEmail> = {}) =>
        mail({
          from: "mailer-daemon@mail.example.test",
          senderAuth: auth.aligned("mail.example.test"),
          inReplyTo: send.rfcMessageId,
          references: [send.rfcMessageId],
          subject: "Undeliverable: Re: Order help",
          text: `550 5.1.1 eve@customer.test: user unknown\nOriginal-Message-ID: ${send.rfcMessageId}\nAction: failed\nStatus: 5.1.1`,
          signals: {
            autoSubmitted: ["auto-replied"],
            precedence: [],
            listHeaders: false,
            envelopeFrom: "",
            reportType: "delivery-status",
          },
          ...over,
        });

      it("a notice that perfectly mimics a genuine bounce, even with a passing sender check, changes nothing", async () => {
        const send = await sentEmail();
        const before = await snapshot();
        const res = await deliver(notice(send));
        expect(res.body.status).toBe("ignored");
        const after = await snapshot();
        expect(after).toEqual(before);
        expect(after.sends[0]).toMatchObject({
          status: "SENT",
          deliveryLevel: "NONE",
          complained: false,
        });
        expect(after.suppressions).toBe(0);
      });

      it.each([
        [
          "from an ordinary customer address",
          { from: "eve@customer.test", senderAuth: auth.aligned("customer.test") },
        ],
        ["with no sender authentication at all", { senderAuth: auth.none }],
        [
          "from an address spoofing the platform domain (a loop)",
          { from: `mailer-daemon@${DOMAIN}` },
        ],
      ] as [string, Partial<NormalizedInboundEmail>][])(
        "a spoofed notice %s changes nothing",
        async (_label, patch) => {
          const send = await sentEmail();
          const before = await snapshot();
          await deliver(notice(send, patch));
          expect(await snapshot()).toEqual(before);
        },
      );

      it("the same notice repeated and out of order is just as inert", async () => {
        const send = await sentEmail();
        const before = await snapshot();
        for (let i = 0; i < 3; i++) await deliver(notice(send));
        await deliver(notice(send, { signals: undefined, automated: true }));
        expect(await snapshot()).toEqual(before);
      });

      it("a notice with no signals from an ordinary sender is just a customer message: it is stored as text and still changes no outcome", async () => {
        // Without structured evidence nothing can tell it from a person typing the same words; it must not become a receipt.
        const send = await sentEmail();
        const res = await deliver(
          mail({
            inReplyTo: send.rfcMessageId,
            references: [send.rfcMessageId],
            text: "Delivery Status Notification (Failure): user unknown. Status: 5.1.1",
          }),
        );
        expect(res.body.status).toBe("processed");
        const after = await snapshot();
        expect(after.sends[0]).toMatchObject({ status: "SENT", deliveryLevel: "NONE" });
        expect(after.suppressions).toBe(0);
        expect(after.deliveryEvents).toBe(0);
      });

      it("a notice for an unknown Message-ID, or one addressed to another organization, changes nothing anywhere", async () => {
        const send = await sentEmail();
        const before = await snapshot();
        await deliver(notice({ rfcMessageId: "<does-not-exist@mail.platform.test>" }));
        // Org B's address, but naming ORG A's send: it can reach neither org A's send nor org A's conversation.
        await deliver(notice(send, { deliveredTo: [ADDRESS_B], to: [ADDRESS_B] }));
        expect(await snapshot()).toEqual(before);
      });

      it("a failure notice naming another tenant's send cannot suppress anyone in either tenant", async () => {
        const send = await sentEmail();
        await deliver(
          notice(send, {
            deliveredTo: [ADDRESS_B],
            to: [ADDRESS_B],
            text: "complaint: eve@customer.test is spam",
          }),
        );
        const c = await db();
        expect(await c.emailSuppression.count()).toBe(0);
        expect(await c.emailDeliveryEvent.count()).toBe(0);
      });
    });

    describe("the authenticated path is still the only way to a bounce", () => {
      it("a signed provider delivery notification applies, suppresses once and is unaffected by notice emails before or after it", async () => {
        const send = await sentEmail();
        const fakeNotice = mail({
          from: "mailer-daemon@mail.example.test",
          inReplyTo: send.rfcMessageId,
          signals: {
            autoSubmitted: [],
            precedence: [],
            listHeaders: false,
            envelopeFrom: "",
            reportType: "delivery-status",
          },
        });
        await deliver(fakeNotice);
        const receipt = provider.signedWebhook({
          type: "delivery",
          id: "evt-1",
          providerMessageId: send.providerMessageId,
          event: "bounced",
          code: "mailbox_unknown",
        });
        expect((await handleInboundWebhook(receipt)).body.status).toBe("processed");
        await deliver(fakeNotice);
        expect((await handleInboundWebhook(receipt)).body.status).toBe("duplicate");
        // An out-of-order "delivered" after the bounce does not undo it.
        await handleInboundWebhook(
          provider.signedWebhook({
            type: "delivery",
            id: "evt-2",
            providerMessageId: send.providerMessageId,
            event: "delivered",
            code: null,
          }),
        );
        const c = await db();
        expect(await c.outboundEmail.findUniqueOrThrow({ where: { id: send.id } })).toMatchObject({
          status: "SENT",
          deliveryLevel: "NEGATIVE",
          deliveryNegative: "BOUNCED",
        });
        expect(await c.emailSuppression.findMany()).toEqual([
          expect.objectContaining({
            organizationId: t.orgA.id,
            address: "eve@customer.test",
            reason: "BOUNCE",
          }),
        ]);
        expect(await c.emailSuppressionAudit.count()).toBe(1);
        expect(await c.emailDeliveryEvent.count()).toBe(2);
      });
    });
  },
);

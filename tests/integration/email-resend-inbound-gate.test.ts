import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import { setEmailProviderForTesting } from "@/server/email";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import {
  classifyHeldMessage,
  convertHeldMessage,
  getHeldMessage,
  listHeldMessages,
} from "@/server/email/held-review";
import { ResendEmailProvider } from "@/server/email/resend-provider";
import { checkEmailReadiness } from "@/server/email/readiness";
import { Secret } from "@/server/email/secret";
import { setEmailEnabled } from "@/server/email/settings";
import { ConflictError } from "@/server/errors";
import { metrics } from "@/server/observability/metrics";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import {
  API_KEY,
  WEBHOOK_SECRET,
  forbidNetwork,
  json,
  mockResend,
  resendEvent,
  signedResendWebhook,
  type MockReply,
} from "../helpers/resend-mock";
import { as, setupTenants } from "../helpers/tenants";

vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

const DOMAIN = "mail.platform.test";
const ADDRESS_A = `help-a@${DOMAIN}`;
let counter = 0;

/** A Resend adapter whose INBOUND readiness is declared verified (what the recorded sandbox evidence would allow). */
class VerifiedInboundResend extends ResendEmailProvider {
  override readonly inboundReadiness = {
    status: "verified",
    evidence: "docs/email-provider-evidence-resend.md",
  } as const;
}

/**
 * The inbound activation gate (Phase H) and the full Resend -> held -> staff review path, against disposable PostgreSQL with the
 * Resend API MOCKED. `forbidNetwork` fails any test that reaches the real network: no request leaves the process, no email is
 * sent or received. These tests prove how the PLATFORM behaves; they are not evidence of how Resend behaves.
 */
describeDb(
  "inbound activation gate and the end-to-end review path (mocked Resend API only)",
  () => {
    let t: Awaited<ReturnType<typeof setupTenants>>;
    let mock = mockResend();
    let blocked: ReturnType<typeof forbidNetwork>;
    const db = async () => (await import("@/db/client")).getDb();

    const adapter = (verified: boolean) => {
      const options = {
        apiKey: new Secret(API_KEY),
        webhookSecret: new Secret(WEBHOOK_SECRET),
        fetch: (url: string, init: RequestInit) => mock.fetch(url, init),
        platformDomain: DOMAIN,
      };
      return verified ? new VerifiedInboundResend(options) : new ResendEmailProvider(options);
    };

    const production = async () => {
      vi.stubEnv("NODE_ENV", "production");
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
    };

    // The notification must name the message the mocked API answers about, so `message()` remembers the id it was given.
    let lastMessageId: string | null = null;
    const message = (id: string, over: Record<string, unknown> = {}) => ({
      id: (lastMessageId = id),
      from: "eve@customer.test",
      to: [ADDRESS_A],
      cc: [],
      received_for: [ADDRESS_A],
      subject: "Help with my order",
      text: "My order has not arrived.",
      headers: { from: "Eve Example <eve@customer.test>" },
      message_id: `<g${++counter}@customer.test>`,
      created_at: new Date().toISOString(),
      attachments: [],
      authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
      ...over,
    });
    const notification = (id: string, svixId = `msg_${++counter}`) =>
      signedResendWebhook(
        resendEvent("email.received", {
          email_id: id,
          from: "eve@customer.test",
          to: [ADDRESS_A],
          received_for: [ADDRESS_A],
        }),
        { id: svixId },
      );
    const deliver = (
      reply: MockReply,
      id = lastMessageId ?? `rcv-${++counter}`,
      svixId?: string,
    ) => {
      lastMessageId = null;
      mock = mockResend([reply]);
      return handleInboundWebhook(notification(id, svixId));
    };
    const counts = async () => {
      const c = await db();
      return {
        customers: await c.customer.count(),
        conversations: await c.conversation.count(),
        messages: await c.message.count(),
        held: await c.emailHeldMessage.count(),
        ledger: await c.emailWebhookEvent.count(),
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
      t = await setupTenants();
      mock = mockResend();
      setAutomationQueueForTesting(new RecordingQueue());
      await emailSettingsRepository.create({
        organizationId: t.orgA.id,
        localPart: "help-a",
        supportAddress: ADDRESS_A,
        fromName: "Support",
      });
      await emailSettingsRepository.setStatus(t.orgA.id, "ACTIVE", null);
      as(t.adminA);
      metrics.reset();
    });

    afterEach(async () => {
      expect(blocked).not.toHaveBeenCalled();
      setEmailProviderForTesting(undefined);
      setAutomationQueueForTesting(undefined);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
    });

    afterAll(async () => {
      await resetDatabase();
      await disconnectDatabase();
    });

    describe("production with an UNVERIFIED inbound (the shipped Resend declaration): the gate is closed", () => {
      beforeEach(async () => {
        await emailSettingsRepository.setEnabled(t.orgA.id, true);
        await production();
        setEmailProviderForTesting(adapter(false));
      });

      it("an authentic email.received is acknowledged only as QUARANTINED: no fetch, no ledger entry, no held mail, one pointer row", async () => {
        const res = await deliver(json(200, message("rcv-1")));
        expect(res).toEqual({ status: 200, body: { status: "quarantined" } });
        expect(mock.calls).toHaveLength(0);
        expect(await counts()).toEqual({
          customers: 0,
          conversations: 0,
          messages: 0,
          held: 0,
          ledger: 0,
        });
        expect(await (await db()).emailInboundPending.count({ where: { status: "PENDING" } })).toBe(
          1,
        );
        expect(
          metrics.total("email_inbound_refused_total", { reason: "inbound_not_verified" }),
        ).toBe(1);
      });

      it("a forged request is still refused as unauthorized (the gate is behind the signature) and counts as a signature failure", async () => {
        const request = notification("rcv-1");
        const res = await handleInboundWebhook({
          ...request,
          rawBody: request.rawBody.replace("rcv-1", "rcv-2"),
        });
        expect(res.status).toBe(401);
        expect(metrics.total("email_inbound_refused_total")).toBe(0);
        expect(metrics.total("email_webhook_rejected_total", { reason: "bad_signature" })).toBe(1);
        expect(mock.calls).toHaveLength(0);
      });

      it("delivery receipts are NOT gated by it (a separate path: it reaches receipt handling, not the inbound refusal)", async () => {
        const request = signedResendWebhook(
          resendEvent("email.delivered", { email_id: "unknown-send" }),
          { id: "msg_delivery" },
        );
        const res = await handleInboundWebhook(request);
        expect(res.status).not.toBe(404);
        expect(metrics.total("email_inbound_refused_total")).toBe(0);
      });

      it("an organization cannot be switched on, and readiness says inbound is unverified", async () => {
        await emailSettingsRepository.setEnabled(t.orgA.id, false);
        await expect(
          setEmailEnabled(await requireOrganizationContext(), true),
        ).rejects.toBeInstanceOf(ConflictError);
        expect((await emailSettingsRepository.findByOrganization(t.orgA.id))?.enabled).toBe(false);
        expect(checkEmailReadiness().email.inbound).toBe("unverified");
      });

      it("the gate is closed by default: the shipped Resend adapter declares inbound but verified nothing", async () => {
        expect(adapter(false).inboundReadiness).toEqual({ status: "declared", evidence: null });
      });
    });

    describe("outside production the same adapter receives (development and tests)", () => {
      beforeEach(async () => {
        await emailSettingsRepository.setEnabled(t.orgA.id, true);
        setEmailProviderForTesting(adapter(false));
      });

      it("is held for review, never a customer or conversation", async () => {
        const res = await deliver(json(200, message("rcv-dev")));
        expect(res.status).toBe(200);
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          held: 1,
        });
        expect(checkEmailReadiness().email.inbound).toBe("accepting");
      });
    });

    describe("production with inbound DECLARED verified (evidence recorded): accepted, still held for review", () => {
      beforeEach(async () => {
        await emailSettingsRepository.setEnabled(t.orgA.id, true);
        await production();
        setEmailProviderForTesting(adapter(true));
      });

      it("is accepted and held; readiness says accepting; the sender evidence is classified as provider verdicts only", async () => {
        const res = await deliver(json(200, message("rcv-1")));
        expect(res).toMatchObject({ status: 200, body: { status: "held" } });
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          held: 1,
        });
        expect(checkEmailReadiness().email.inbound).toBe("accepting");
        expect(
          metrics.total("email_sender_auth_evidence_total", { evidence: "provider_verdicts_only" }),
        ).toBe(1);
        expect(metrics.total("email_inbound_refused_total")).toBe(0);
      });

      it("every verdict combination, including all-pass with DMARC pass, is held: verdicts are not evidence", async () => {
        for (const [spf, dkim, dmarc] of [
          ["pass", "pass", "pass"],
          ["fail", "fail", "fail"],
          ["gray", "unknown", "processing_failed"],
        ]) {
          const res = await deliver(
            json(200, message(`rcv-${spf}-${dkim}`, { authentication: { spf, dkim, dmarc } })),
          );
          expect(res).toMatchObject({ body: { status: "held" } });
        }
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          held: 3,
        });
      });

      it("missing authentication is told apart from failed: stored as absent, with the same hold", async () => {
        await deliver(json(200, message("rcv-none", { authentication: undefined })));
        await deliver(
          json(
            200,
            message("rcv-fail", { authentication: { spf: "fail", dkim: "fail", dmarc: "fail" } }),
          ),
        );
        const rows = await (
          await db()
        ).emailHeldMessage.findMany({ orderBy: { providerMessageId: "asc" } });
        const detail = (id: string) =>
          rows.find((r) => r.providerMessageId === id)?.authDetail as Record<string, unknown>;
        expect(detail("resend:rcv-none")).toMatchObject({
          evidence: "provider_verdicts_only",
          providerVerdicts: { spf: "absent", dkim: "absent", dmarc: "absent" },
        });
        expect(detail("resend:rcv-fail")).toMatchObject({
          evidence: "provider_verdicts_only",
          providerVerdicts: { spf: "fail", dkim: "fail", dmarc: "fail" },
        });
        for (const row of rows) expect([row.spf, row.dkim]).toEqual(["none", "none"]);
      });

      it("a duplicate delivery of the same notification is counted and stores nothing more", async () => {
        await deliver(json(200, message("rcv-1")), "rcv-1", "msg_same");
        const before = await counts();
        const again = await handleInboundWebhook(notification("rcv-1", "msg_same"));
        expect(again).toEqual({ status: 200, body: { status: "duplicate" } });
        expect(await counts()).toEqual(before);
        expect(metrics.total("email_webhook_replayed_total", { kind: "inbound" })).toBe(1);
      });

      it("permanent and retryable fetch failures are told apart in the metrics, and only the proven permanent ones are acknowledged", async () => {
        const key = (status: number, name: string) =>
          json(status, { statusCode: status, name, message: "provider text" });
        expect((await deliver(key(401, "restricted_api_key"))).status).toBe(503);
        expect((await deliver(key(400, "validation_error"))).status).toBe(503);
        expect((await deliver(key(409, "resource_locked"))).status).toBe(503);
        expect((await deliver(key(403, "email_above_quota"))).status).toBe(200);
        expect(metrics.total("email_fetch_failure_total", { kind: "credential" })).toBe(1);
        expect(metrics.total("email_fetch_failure_total", { kind: "other" })).toBe(2);
        expect(metrics.total("email_fetch_permanent_total", { reason: "over_quota" })).toBe(1);
        expect(metrics.total("email_fetch_unavailable_total")).toBe(3);
        // The three retryable ones left no trace in the ledger; the permanent one is recorded once.
        const ledger = await (await db()).emailWebhookEvent.findMany();
        expect(ledger.map((r) => `${r.outcome}:${r.reason}`)).toEqual(["IGNORED:fetch_over_quota"]);
      });

      it("an unroutable message (no received_for) is counted, ignored and never guessed from To", async () => {
        const res = await deliver(
          json(200, message("rcv-1", { received_for: [], to: [ADDRESS_A] })),
        );
        expect(res).toEqual({ status: 200, body: { status: "ignored" } });
        expect(metrics.total("email_fetch_permanent_total", { reason: "unroutable" })).toBe(1);
        expect(await counts()).toMatchObject({ held: 0, customers: 0 });
      });
    });

    describe("end to end: Resend notification -> fetch -> held -> staff review -> explicit conversion", () => {
      beforeEach(async () => {
        await emailSettingsRepository.setEnabled(t.orgA.id, true);
        await production();
        setEmailProviderForTesting(adapter(true));
      });

      it("the message waits for a person, is shown as plain text with its evidence class, and only an explicit conversion creates anything", async () => {
        await deliver(
          json(
            200,
            message("rcv-e2e", {
              text: "",
              html: '<p>Where is my <b>order</b>?</p><script>fetch("http://169.254.169.254")</script><a href="http://evil.test/x">x</a>',
              attachments: [
                { id: "a1", filename: "receipt.pdf", content_type: "application/pdf", size: 99 },
              ],
            }),
          ),
          "rcv-e2e",
        );
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          held: 1,
        });
        const calls = mock.calls.map((c) => c.url);
        expect(calls).toEqual(["https://api.resend.com/emails/receiving/rcv-e2e?html_format=cid"]);

        const ctx = await requireOrganizationContext();
        const page = await listHeldMessages(ctx, {
          page: 1,
          pageSize: 10,
          status: ["AWAITING_REVIEW"],
        });
        expect(page.total).toBe(1);
        const id = page.items[0].id;
        const detail = await getHeldMessage(ctx, id);
        expect(detail).toMatchObject({
          bodyFormat: "text",
          reason: "UNAUTHENTICATED_SENDER",
          fromAddress: "eve@customer.test",
          attachments: [{ filename: "receipt.pdf", contentType: "application/pdf", size: 99 }],
        });
        expect(detail.body).toContain("Where is my order?");
        expect(detail.body).not.toContain("<");
        expect(detail.senderAuth.detail).toMatchObject({
          evidence: "provider_verdicts_only",
          providerVerdicts: { spf: "pass", dkim: "pass", dmarc: "pass" },
        });

        await classifyHeldMessage(ctx, id, { classification: "LEGITIMATE" });
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0, messages: 0 });

        const converted = await convertHeldMessage(ctx, id, { mode: "new_customer" });
        expect(converted.message.status).toBe("CONVERTED");
        expect(await counts()).toMatchObject({
          customers: 1,
          conversations: 1,
          messages: 1,
          held: 1,
        });
        const client = await db();
        expect(await client.emailMessage.findFirstOrThrow()).toMatchObject({
          providerMessageId: "resend:rcv-e2e",
          direction: "INBOUND",
        });
        const audits = await client.emailHeldAudit.findMany({ orderBy: { createdAt: "asc" } });
        expect(audits.map((a) => [a.action, a.actorUserId])).toEqual([
          ["classify", t.adminA.id],
          ["convert", t.adminA.id],
        ]);

        // The provider announces the same email again: a duplicate, nothing new, and delivery state is untouched.
        const again = await deliver(json(200, message("rcv-e2e")), "rcv-e2e");
        expect(again).toMatchObject({ status: 200, body: { status: "duplicate" } });
        expect(await counts()).toMatchObject({
          customers: 1,
          conversations: 1,
          messages: 1,
          held: 1,
        });
        expect(await client.outboundEmail.count()).toBe(0);
        expect(await client.emailSuppression.count()).toBe(0);
        expect(await client.emailDeliveryEvent.count()).toBe(0);
      });

      it("review and conversion failures are counted by action and outcome (refused vs error)", async () => {
        await deliver(json(200, message("rcv-m")), "rcv-m");
        const ctx = await requireOrganizationContext();
        const id = (await listHeldMessages(ctx, { page: 1, pageSize: 10 })).items[0].id;
        await expect(
          convertHeldMessage(ctx, id, {
            mode: "existing_customer",
            customerId: "00000000-0000-4000-8000-000000000001",
          }),
        ).rejects.toThrow();
        expect(
          metrics.total("email_held_review_total", { action: "convert", outcome: "refused" }),
        ).toBe(1);

        const { emailHeldRepository } = await import("@/server/repositories/email-held");
        vi.spyOn(emailHeldRepository, "recordAudit").mockRejectedValueOnce(new Error("boom"));
        await expect(convertHeldMessage(ctx, id, { mode: "new_customer" })).rejects.toThrow("boom");
        expect(
          metrics.total("email_held_review_total", { action: "convert", outcome: "error" }),
        ).toBe(1);
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0, messages: 0 });
      });
    });
  },
);

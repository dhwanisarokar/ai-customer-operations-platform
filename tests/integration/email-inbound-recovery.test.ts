import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { setEmailProviderForTesting } from "@/server/email";
import { INBOUND_LIMITS } from "@/server/email/inbound";
import { INBOUND_RECONCILE, reconcilePendingInbound } from "@/server/email/inbound-reconcile";
import { handleInboundWebhook } from "@/server/email/inbound-webhook";
import { ResendEmailProvider } from "@/server/email/resend-provider";
import { Secret } from "@/server/email/secret";
import { collectGauges, evaluateAlerts } from "@/server/maintenance";
import { metrics } from "@/server/observability/metrics";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailInboundPendingRepository } from "@/server/repositories/email-inbound-pending";
import { emailSettingsRepository } from "@/server/repositories/email-settings";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { RecordingQueue } from "../helpers/recording-queue";
import {
  API_KEY,
  WEBHOOK_SECRET,
  errorReply,
  forbidNetwork,
  json,
  mockResend,
  resendEvent,
  signedResendWebhook,
  type MockReply,
} from "../helpers/resend-mock";
import { setupTenants } from "../helpers/tenants";

const DOMAIN = "mail.platform.test";
const ADDRESS_A = `help-a@${DOMAIN}`;
let counter = 0;

/** Resend whose INBOUND readiness is declared verified: the gate OPEN (what recorded sandbox evidence would allow). */
class VerifiedInboundResend extends ResendEmailProvider {
  override readonly inboundReadiness = {
    status: "verified",
    evidence: "docs/email-provider-evidence-resend.md",
  } as const;
}

/**
 * Acknowledgement and recovery of authentic `email.received` notifications across a closed and a re-opened inbound gate, against
 * disposable PostgreSQL with the Resend API MOCKED (`forbidNetwork` fails any test that reaches the real network). These prove what
 * the PLATFORM does with the notifications it is handed; nothing here is evidence of how Resend retries or redelivers.
 */
describeDb("inbound acknowledgement and recovery (mocked Resend API only)", () => {
  let t: Awaited<ReturnType<typeof setupTenants>>;
  let mock = mockResend();
  let blocked: ReturnType<typeof forbidNetwork>;
  const db = async () => (await import("@/db/client")).getDb();

  const adapter = (open: boolean) => {
    const options = {
      apiKey: new Secret(API_KEY),
      webhookSecret: new Secret(WEBHOOK_SECRET),
      fetch: (url: string, init: RequestInit) => mock.fetch(url, init),
      platformDomain: DOMAIN,
    };
    return open ? new VerifiedInboundResend(options) : new ResendEmailProvider(options);
  };
  const setGate = (open: boolean) => setEmailProviderForTesting(adapter(open));

  const message = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    from: "eve@customer.test",
    to: [ADDRESS_A],
    cc: [],
    received_for: [ADDRESS_A],
    subject: "Help with my order",
    text: "My order has not arrived.",
    headers: { from: "Eve Example <eve@customer.test>" },
    message_id: `<r${++counter}@customer.test>`,
    created_at: new Date().toISOString(),
    attachments: [],
    authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
    ...over,
  });
  /** The provider serves `body` (a fresh Response per request) for every fetch. */
  const serve = (build: () => MockReply) => {
    mock = mockResend(() => build());
  };
  const serveMessage = (id: string, over: Record<string, unknown> = {}) =>
    serve(() => json(200, message(id, over)));

  const notification = (emailId: string, svixId: string) =>
    signedResendWebhook(
      resendEvent("email.received", {
        email_id: emailId,
        from: "eve@customer.test",
        to: [ADDRESS_A],
        received_for: [ADDRESS_A],
      }),
      { id: svixId },
    );
  const deliver = (emailId: string, svixId = `msg_${++counter}`) =>
    handleInboundWebhook(notification(emailId, svixId));

  const counts = async () => {
    const c = await db();
    return {
      customers: await c.customer.count(),
      conversations: await c.conversation.count(),
      messages: await c.message.count(),
      held: await c.emailHeldMessage.count(),
      ledger: await c.emailWebhookEvent.count(),
      pending: await c.emailInboundPending.count({ where: { status: "PENDING" } }),
    };
  };
  const pendingRow = async (replayKey: string) =>
    (await db()).emailInboundPending.findUniqueOrThrow({ where: { replayKey } });

  beforeEach(async () => {
    blocked = forbidNetwork();
    vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("EMAIL_PROVIDER_API_KEY", API_KEY);
    vi.stubEnv("EMAIL_WEBHOOK_SECRET", WEBHOOK_SECRET);
    vi.stubEnv("NODE_ENV", "production");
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
    await emailSettingsRepository.setEnabled(t.orgA.id, true);
    setGate(false);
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

  describe("gate closed: every acknowledgement is backed by a durable record", () => {
    it("a closed-gate delivery is acknowledged as quarantined ONLY with a pointer row; it creates no customer, conversation, message, held mail or ledger entry", async () => {
      serveMessage("rcv-1");
      const res = await deliver("rcv-1", "msg_a");
      expect(res).toEqual({ status: 200, body: { status: "quarantined" } });
      expect(mock.calls).toHaveLength(0); // the provider is not asked for anything
      expect(await counts()).toEqual({
        customers: 0,
        conversations: 0,
        messages: 0,
        held: 0,
        ledger: 0,
        pending: 1,
      });
      expect(await pendingRow("resend:msg_a")).toMatchObject({
        providerRef: "rcv-1",
        status: "PENDING",
        reason: "inbound_not_verified",
        attempts: 0,
      });
      expect(metrics.total("email_inbound_quarantined_total", { result: "created" })).toBe(1);
      expect(metrics.total("email_inbound_refused_total")).toBe(1);
    });

    it("the quarantine row is a pointer: only the provider id and the notification key, never a tenant, address, subject or body", async () => {
      await deliver("rcv-1", "msg_a");
      const row = await pendingRow("resend:msg_a");
      expect(Object.keys(row).sort()).toEqual(
        [
          "attempts",
          "createdAt",
          "id",
          "leasedUntil",
          "providerRef",
          "reason",
          "replayKey",
          "resolvedAt",
          "status",
        ].sort(),
      );
      expect(JSON.stringify(row)).not.toMatch(/eve@|customer\.test|order|help-a/);
    });

    it("an invalid signature is rejected before anything: no row, no fetch, no ledger", async () => {
      const request = notification("rcv-1", "msg_a");
      const res = await handleInboundWebhook({
        ...request,
        rawBody: request.rawBody.replace("rcv-1", "rcv-2"),
      });
      expect(res.status).toBe(401);
      expect(await counts()).toMatchObject({ pending: 0, ledger: 0, held: 0 });
      expect(mock.calls).toHaveLength(0);
    });

    it("the same notification delivered again is one row (a provider retry); a concurrent pair is one row", async () => {
      await deliver("rcv-1", "msg_a");
      const again = await deliver("rcv-1", "msg_a");
      expect(again).toEqual({ status: 200, body: { status: "quarantined" } });
      const [x, y] = await Promise.all([deliver("rcv-2", "msg_b"), deliver("rcv-2", "msg_b")]);
      expect(x.status).toBe(200);
      expect(y.status).toBe(200);
      expect(await (await db()).emailInboundPending.count()).toBe(2);
    });

    it("if the pointer cannot be written the answer is a FAILURE, not an acknowledgement, and nothing is recorded", async () => {
      vi.spyOn(emailInboundPendingRepository, "quarantine").mockRejectedValueOnce(
        new Error("connection lost"),
      );
      await expect(deliver("rcv-1", "msg_a")).rejects.toThrow("connection lost"); // the route turns this into a 500
      expect(await counts()).toMatchObject({ pending: 0, ledger: 0 });
    });

    it("a full quarantine is answered 503 and records nothing: it never claims the notification is safe", async () => {
      vi.spyOn(emailInboundPendingRepository, "quarantine").mockResolvedValueOnce("full");
      const res = await deliver("rcv-1", "msg_a");
      expect(res).toEqual({ status: 503, body: { status: "quarantine_full" } });
      expect(await counts()).toMatchObject({ pending: 0, ledger: 0 });
      expect(metrics.total("email_inbound_quarantine_full_total")).toBe(1);
    });

    it("the bound is real: at the cap a new notification is 'full' and an already quarantined one is still 'exists'", async () => {
      const repo = emailInboundPendingRepository;
      expect(
        await repo.quarantine(
          { replayKey: "k1", providerRef: "a", reason: "inbound_not_verified" },
          1,
        ),
      ).toBe("created");
      expect(
        await repo.quarantine(
          { replayKey: "k2", providerRef: "b", reason: "inbound_not_verified" },
          1,
        ),
      ).toBe("full");
      expect(
        await repo.quarantine(
          { replayKey: "k1", providerRef: "a", reason: "inbound_not_verified" },
          1,
        ),
      ).toBe("exists");
    });

    it("a notification already consumed (ledger) is answered duplicate even while the gate is closed: it is not quarantined again", async () => {
      await emailInboundRepository.recordWebhookEvent("resend:msg_a", "HELD", null);
      const res = await deliver("rcv-1", "msg_a");
      expect(res).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(await counts()).toMatchObject({ pending: 0 });
    });

    it("the reconciler does nothing while the gate is closed (no claim, no fetch)", async () => {
      await deliver("rcv-1", "msg_a");
      const result = await reconcilePendingInbound();
      expect(result).toMatchObject({ skipped: "gate_closed", claimed: 0 });
      expect(mock.calls).toHaveLength(0);
      expect((await pendingRow("resend:msg_a")).attempts).toBe(0);
    });
  });

  describe("gate re-opened: recovery of the quarantine", () => {
    it("reconciles every pending notification through the normal pipeline: held for review, ledger written, pointer RECONCILED", async () => {
      for (const n of [1, 2, 3]) await deliver(`rcv-${n}`, `msg_${n}`);
      expect(await counts()).toMatchObject({ pending: 3, held: 0 });

      setGate(true);
      mock = mockResend((call) => json(200, message(call.url.split("/").pop()!.split("?")[0])));
      const result = await reconcilePendingInbound();
      expect(result).toMatchObject({ skipped: null, claimed: 3, reconciled: 3, failed: 0 });

      expect(await counts()).toEqual({
        customers: 0, // held for review, never a customer
        conversations: 0,
        messages: 0,
        held: 3,
        ledger: 3,
        pending: 0,
      });
      expect(await pendingRow("resend:msg_1")).toMatchObject({
        status: "RECONCILED",
        reason: "held",
      });
      expect(metrics.total("email_inbound_reconciled_total", { outcome: "held" })).toBe(3);
    });

    it("a second reconcile pass finds nothing (idempotent), and a redelivered notification is a duplicate afterwards", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      serveMessage("rcv-1");
      await reconcilePendingInbound();
      const second = await reconcilePendingInbound();
      expect(second.claimed).toBe(0);
      const redelivered = await deliver("rcv-1", "msg_a");
      expect(redelivered).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, pending: 0 });
    });

    it("two workers reconciling at once produce one logical result (leases, the ledger and per-organization dedupe)", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      serveMessage("rcv-1");
      const [a, b] = await Promise.all([reconcilePendingInbound(), reconcilePendingInbound()]);
      expect(a.claimed + b.claimed).toBe(1);
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, pending: 0 });
    });

    it("a notification the provider redelivers after the gate opened is processed by the normal path and finishes its pointer", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      serveMessage("rcv-1");
      const res = await deliver("rcv-1", "msg_a");
      expect(res).toMatchObject({ status: 200, body: { status: "held" } });
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "RECONCILED" });
      expect((await reconcilePendingInbound()).claimed).toBe(0);
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, pending: 0 });
    });

    it("a pointer whose notification is already in the ledger is closed without a fetch", async () => {
      await deliver("rcv-1", "msg_a");
      await emailInboundRepository.recordWebhookEvent("resend:msg_a", "PROCESSED", null);
      setGate(true);
      const result = await reconcilePendingInbound();
      expect(result.reconciled).toBe(1);
      expect(mock.calls).toHaveLength(0);
      expect(await pendingRow("resend:msg_a")).toMatchObject({
        status: "RECONCILED",
        reason: "already_consumed",
      });
    });

    it("a crash AFTER the message was stored but BEFORE the ledger/pointer were written is repaired by the next pass without a duplicate", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      serveMessage("rcv-1");
      vi.spyOn(emailInboundRepository, "recordWebhookEvent").mockRejectedValueOnce(
        new Error("process killed"),
      );
      const first = await reconcilePendingInbound();
      expect(first).toMatchObject({ claimed: 1, retrying: 1 });
      expect(await counts()).toMatchObject({ held: 1, ledger: 0, pending: 1 }); // stored, not yet recorded

      const later = new Date(Date.now() + 2 * INBOUND_RECONCILE.backoffCapMs);
      const second = await reconcilePendingInbound({ now: later });
      expect(second).toMatchObject({ claimed: 1, reconciled: 1 });
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, pending: 0 }); // still ONE held message
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "RECONCILED" });
      expect(metrics.total("email_inbound_reconcile_error_total")).toBe(1);
    });

    it("a retryable fetch failure keeps the pointer pending with backoff, and a later pass succeeds", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(503, "application_error")]);
      const now = new Date();
      const first = await reconcilePendingInbound({ now });
      expect(first).toMatchObject({ claimed: 1, retrying: 1, reconciled: 0 });
      const row = await pendingRow("resend:msg_a");
      expect(row).toMatchObject({ status: "PENDING", attempts: 1 });
      expect(row.leasedUntil!.getTime()).toBeGreaterThan(now.getTime());
      expect(await counts()).toMatchObject({ ledger: 0, held: 0 });

      // Not claimable before the backoff elapsed: no storm.
      expect((await reconcilePendingInbound({ now })).claimed).toBe(0);

      serveMessage("rcv-1");
      const later = new Date(now.getTime() + INBOUND_RECONCILE.backoffCapMs + 1000);
      expect(await reconcilePendingInbound({ now: later })).toMatchObject({ reconciled: 1 });
      expect(metrics.total("email_inbound_reconcile_retry_total", { cause: "unavailable" })).toBe(
        1,
      );
    });

    it("a credential problem (401) is retried, never consumed: a rotated key must not lose the message", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(401, "restricted_api_key")]);
      await reconcilePendingInbound();
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "PENDING" });
      expect(await counts()).toMatchObject({ ledger: 0 });
    });

    it("a PERMANENT fetch failure (422) ends the pointer FAILED with a coded reason and records the ledger", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(422, "invalid_parameter")]);
      const result = await reconcilePendingInbound();
      expect(result).toMatchObject({ failed: 1, reconciled: 0 });
      expect(await pendingRow("resend:msg_a")).toMatchObject({
        status: "FAILED",
        reason: "fetch_rejected",
      });
      expect(await counts()).toMatchObject({ ledger: 1, held: 0 });
      expect(
        metrics.total("email_inbound_reconcile_failed_total", { reason: "fetch_rejected" }),
      ).toBe(1);
    });

    it("a message the provider no longer serves because it arrived over quota (403 email_above_quota) is FAILED and raises the critical alert", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(403, "email_above_quota")]);
      await reconcilePendingInbound();
      expect(await pendingRow("resend:msg_a")).toMatchObject({
        status: "FAILED",
        reason: "fetch_over_quota",
      });
      const alerts = evaluateAlerts(await collectGauges());
      expect(alerts.map((a) => `${a.severity}:${a.name}`)).toContain(
        "critical:email_inbound_reconcile_failed",
      );
    });

    it("a malformed provider answer is permanent (FAILED fetch_malformed); an unroutable message is consumed as ignored", async () => {
      await deliver("rcv-1", "msg_a");
      await deliver("rcv-2", "msg_b");
      setGate(true);
      mock = mockResend((call) =>
        call.url.includes("rcv-1")
          ? json(200, { id: "rcv-1" }) // not a message
          : json(200, message("rcv-2", { received_for: ["nobody@mail.platform.test"] })),
      );
      await reconcilePendingInbound();
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "FAILED" });
      expect(await pendingRow("resend:msg_b")).toMatchObject({
        status: "RECONCILED",
        reason: "unknown_recipient",
      });
      expect(await counts()).toMatchObject({ held: 0, ledger: 2, pending: 0 });
    });

    it("a volume limit never consumes a recovered message: it stays pending and is processed when capacity returns", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      serveMessage("rcv-1");
      const original = INBOUND_LIMITS.perOrganization;
      INBOUND_LIMITS.perOrganization = 0;
      try {
        expect(await reconcilePendingInbound()).toMatchObject({ retrying: 1, reconciled: 0 });
      } finally {
        INBOUND_LIMITS.perOrganization = original;
      }
      expect(await counts()).toMatchObject({ held: 0, ledger: 0, pending: 1 });
      const later = new Date(Date.now() + INBOUND_RECONCILE.backoffCapMs + 1000);
      expect(await reconcilePendingInbound({ now: later })).toMatchObject({ reconciled: 1 });
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, pending: 0 });
    });

    it("a notification still unprocessable after the maximum age AND enough attempts is FAILED expired (counted, alerted), never silently kept or dropped", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(503, "application_error")]);
      await (
        await db()
      ).emailInboundPending.updateMany({
        data: { attempts: INBOUND_RECONCILE.minAttemptsBeforeExpiry - 1 },
      });
      const late = new Date(Date.now() + INBOUND_RECONCILE.maxAgeMs + 1000);
      expect(await reconcilePendingInbound({ now: late })).toMatchObject({ failed: 1 });
      expect(await pendingRow("resend:msg_a")).toMatchObject({
        status: "FAILED",
        reason: "expired",
      });
    });

    it("re-closing the gate stops reconciliation again without losing the pointers", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      setGate(false);
      expect(await reconcilePendingInbound()).toMatchObject({ skipped: "gate_closed" });
      expect(await counts()).toMatchObject({ pending: 1 });
    });

    it("retention deletes resolved pointers only; an open pointer is never deleted", async () => {
      await deliver("rcv-1", "msg_a");
      await deliver("rcv-2", "msg_b");
      await emailInboundPendingRepository.resolve(
        (await pendingRow("resend:msg_b")).id,
        "RECONCILED",
        "held",
        new Date(0),
      );
      expect(await emailInboundPendingRepository.deleteResolvedBefore(new Date())).toBe(1);
      expect(await counts()).toMatchObject({ pending: 1 });
    });
  });

  describe("gate open: acknowledgement after processing", () => {
    beforeEach(() => setGate(true));

    it("a success whose HTTP response was lost is repaired by the redelivery: duplicate, nothing created twice", async () => {
      serveMessage("rcv-1");
      expect(await deliver("rcv-1", "msg_a")).toMatchObject({ body: { status: "held" } });
      const before = await counts();
      // The provider never saw the 200 and sends the same notification again.
      const second = await deliver("rcv-1", "msg_a");
      expect(second).toEqual({ status: 200, body: { status: "duplicate" } });
      expect(await counts()).toEqual(before);
      expect(metrics.total("email_webhook_replayed_total", { kind: "inbound" })).toBe(1);
    });

    it("a crash after the message is durable but before the ledger entry: the handler fails (5xx), the redelivery completes without a duplicate", async () => {
      serveMessage("rcv-1");
      vi.spyOn(emailInboundRepository, "recordWebhookEvent").mockRejectedValueOnce(
        new Error("killed"),
      );
      await expect(deliver("rcv-1", "msg_a")).rejects.toThrow("killed");
      expect(await counts()).toMatchObject({ held: 1, ledger: 0 });
      expect(await deliver("rcv-1", "msg_a")).toMatchObject({ status: 200 });
      expect(await counts()).toMatchObject({ held: 1, ledger: 1 });
    });

    it("concurrent identical deliveries produce one logical result", async () => {
      serveMessage("rcv-1");
      const [x, y] = await Promise.all([deliver("rcv-1", "msg_a"), deliver("rcv-1", "msg_a")]);
      expect([x.status, y.status]).toEqual([200, 200]);
      expect(await counts()).toMatchObject({ held: 1, ledger: 1, customers: 0 });
    });

    it("an ambiguous or transient fetch failure is a 5xx with nothing recorded (never an acknowledgement)", async () => {
      mock = mockResend([errorReply(503, "application_error")]);
      const res = await deliver("rcv-1", "msg_a");
      expect(res.status).toBe(503);
      expect(await counts()).toMatchObject({ held: 0, ledger: 0, pending: 0 });
    });

    it("a permanent fetch failure is acknowledged (200 ignored) and recorded with its coded reason", async () => {
      mock = mockResend([errorReply(422, "invalid_parameter")]);
      const res = await deliver("rcv-1", "msg_a");
      expect(res).toEqual({ status: 200, body: { status: "ignored" } });
      const row = await (
        await db()
      ).emailWebhookEvent.findUniqueOrThrow({
        where: { replayKey: "resend:msg_a" },
      });
      expect(row).toMatchObject({ outcome: "IGNORED", reason: "fetch_rejected" });
    });
  });

  describe("review defects (reproduced before the fix)", () => {
    it("the cap holds under concurrent requests: at most maxOpen pointers exist", async () => {
      const repo = emailInboundPendingRepository;
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, n) =>
          repo.quarantine(
            { replayKey: `k${n}`, providerRef: `ref${n}`, reason: "inbound_not_verified" },
            3,
          ),
        ),
      );
      expect(results.filter((r) => r === "created")).toHaveLength(3);
      expect(await (await db()).emailInboundPending.count({ where: { status: "PENDING" } })).toBe(
        3,
      );
    });

    it("time spent while the gate was closed does not count against a pointer: the first attempts after opening are retried, not expired", async () => {
      await deliver("rcv-1", "msg_a");
      setGate(true);
      mock = mockResend([errorReply(503, "application_error")]);
      const late = new Date(Date.now() + INBOUND_RECONCILE.maxAgeMs + 1000);
      expect(await reconcilePendingInbound({ now: late })).toMatchObject({
        retrying: 1,
        failed: 0,
      });
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "PENDING" });
    });

    it("a pointer that already failed is not re-acknowledged as quarantined when the provider redelivers it", async () => {
      await deliver("rcv-1", "msg_a");
      await emailInboundPendingRepository.resolve(
        (await pendingRow("resend:msg_a")).id,
        "FAILED",
        "expired",
        new Date(),
      );
      const res = await deliver("rcv-1", "msg_a");
      expect(res.body.status).not.toBe("quarantined");
      expect(res.status).toBe(200);
    });

    it("an error while deferring one pointer does not abort the pass for the others", async () => {
      await deliver("rcv-1", "msg_a");
      await deliver("rcv-2", "msg_b");
      setGate(true);
      mock = mockResend((call) =>
        call.url.includes("rcv-1")
          ? errorReply(503, "application_error")
          : json(200, message("rcv-2")),
      );
      vi.spyOn(emailInboundPendingRepository, "defer").mockRejectedValue(new Error("db blip"));
      await expect(reconcilePendingInbound()).resolves.toMatchObject({ claimed: 2 });
      expect(await pendingRow("resend:msg_b")).toMatchObject({ status: "RECONCILED" });
      expect(await pendingRow("resend:msg_a")).toMatchObject({ status: "PENDING" }); // kept, never lost
    });
  });

  describe("monitoring of the quarantine", () => {
    it("gauges report open pointers and the oldest age, and the alerts follow the thresholds", async () => {
      await deliver("rcv-1", "msg_a");
      const later = new Date(Date.now() + 25 * 3600_000);
      const gauges = await collectGauges(later);
      expect(gauges.inboundPending.pending).toBe(1);
      expect(gauges.inboundPending.oldestAgeSeconds).toBeGreaterThanOrEqual(24 * 3600);
      expect(evaluateAlerts(gauges).map((a) => `${a.severity}:${a.name}`)).toContain(
        "critical:email_inbound_pending_stale",
      );
    });
  });
});

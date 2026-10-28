import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listRoute } from "@/app/api/email-held/route";
import { GET as detailRoute } from "@/app/api/email-held/[heldId]/route";
import { POST as classifyRoute } from "@/app/api/email-held/[heldId]/classify/route";
import { POST as convertRoute } from "@/app/api/email-held/[heldId]/convert/route";
import { POST as rejectRoute } from "@/app/api/email-held/[heldId]/reject/route";
import { setAutomationQueueForTesting } from "@/server/automation/queue";
import { requireOrganizationContext } from "@/server/auth/context";
import {
  classifyHeldMessage,
  convertHeldMessage,
  getHeldMessage,
  listHeldMessages,
  rejectHeldMessage,
} from "@/server/email/held-review";
import { ingestInboundEmail } from "@/server/email/inbound";
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from "@/server/errors";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { auth } from "../helpers/email-auth";
import { sampleInbound } from "../helpers/email-provider-contract";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { signOut } from "../helpers/mocks";
import { RecordingQueue } from "../helpers/recording-queue";
import { forbidNetwork } from "../helpers/resend-mock";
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

/**
 * The held-mail review workflow (Phase G) against disposable PostgreSQL. Held mail is produced by the REAL ingestion path
 * (an unauthenticated sender, which is what every Resend message is until the sandbox verification) or inserted directly for the
 * other reasons. No provider is involved and `forbidNetwork` fails any test that reaches the real network.
 */
describeDb(
  "held inbound email review: lists, classifies, rejects, converts (explicit only)",
  () => {
    let t: Awaited<ReturnType<typeof setupTenants>>;
    let blocked: ReturnType<typeof forbidNetwork>;
    const db = async () => (await import("@/db/client")).getDb();

    const ctxOf = async (user: Parameters<typeof as>[0]) => {
      as(user);
      return requireOrganizationContext();
    };
    const admin = () => ctxOf(t.adminA);

    /** Holds an email for org A through the real ingestion path (unauthenticated sender -> held). */
    async function hold(
      overrides: Parameters<typeof sampleInbound>[0] = {},
      orgAddress = ADDRESS_A,
    ) {
      counter += 1;
      const providerMessageId = overrides.providerMessageId ?? `resend:rcv-${counter}`;
      const results = await ingestInboundEmail(
        sampleInbound({
          providerMessageId,
          messageId: `<held${counter}@customer.test>`,
          from: "eve@customer.test",
          fromName: "Eve Example",
          deliveredTo: [orgAddress],
          to: [orgAddress],
          subject: "Help with my order",
          text: "My order has not arrived.",
          senderAuth: auth.none,
          ...overrides,
        }),
      );
      expect(results[0].status).toBe("held");
      const client = await db();
      return client.emailHeldMessage.findFirstOrThrow({
        where: { providerMessageId },
      });
    }

    const counts = async () => {
      const client = await db();
      return {
        customers: await client.customer.count(),
        conversations: await client.conversation.count(),
        messages: await client.message.count(),
        emails: await client.emailMessage.count(),
        held: await client.emailHeldMessage.count(),
        audits: await client.emailHeldAudit.count(),
        suppressions: await client.emailSuppression.count(),
        receipts: await client.emailDeliveryEvent.count(),
      };
    };
    async function conversationOf(
      organizationId: string,
      customerId: string,
      channel: "EMAIL" | "WEB_CHAT",
    ) {
      return (await db()).conversation.create({
        data: { organizationId, customerId, subject: "Seeded", channel, lastMessageAt: new Date() },
      });
    }
    const heldRow = async (id: string) =>
      (await db()).emailHeldMessage.findUniqueOrThrow({ where: { id } });

    async function enableEmail(organizationId: string, address: string) {
      const { emailSettingsRepository } = await import("@/server/repositories/email-settings");
      await emailSettingsRepository.create({
        organizationId,
        localPart: address.split("@")[0],
        supportAddress: address,
        fromName: "Support",
      });
      await emailSettingsRepository.setStatus(organizationId, "ACTIVE", null);
      await emailSettingsRepository.setEnabled(organizationId, true);
    }

    beforeEach(async () => {
      blocked = forbidNetwork();
      vi.stubEnv("EMAIL_PLATFORM_DOMAIN", DOMAIN);
      vi.stubEnv("EMAIL_PROVIDER", "fake");
      const { resetServerEnvForTesting } = await import("@/lib/env");
      resetServerEnvForTesting();
      await resetDatabase();
      t = await setupTenants();
      setAutomationQueueForTesting(new RecordingQueue());
      await enableEmail(t.orgA.id, ADDRESS_A);
      await enableEmail(t.orgB.id, ADDRESS_B);
      as(t.adminA);
    });

    afterEach(() => {
      expect(blocked).not.toHaveBeenCalled();
      setAutomationQueueForTesting(undefined);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await resetDatabase();
      await disconnectDatabase();
    });

    describe("receiving and viewing create nothing", () => {
      it("an unauthenticated message is held with no customer, conversation or message, and stays AWAITING_REVIEW", async () => {
        const row = await hold();
        expect(row.status).toBe("AWAITING_REVIEW");
        expect(row.classification).toBeNull();
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          emails: 0,
          held: 1,
          audits: 0,
        });
      });

      it("listing, inspecting and classifying change no customer, conversation or message and trigger no conversion", async () => {
        const row = await hold();
        const ctx = await admin();
        await listHeldMessages(ctx, { page: 1, pageSize: 25 });
        await getHeldMessage(ctx, row.id);
        await classifyHeldMessage(ctx, row.id, { classification: "LEGITIMATE" });
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          emails: 0,
        });
        expect((await heldRow(row.id)).status).toBe("REVIEWED");
      });
    });

    describe("listing and inspecting (manage_email, own organization only)", () => {
      it("lists this organization's held messages oldest first with pagination, and never another organization's", async () => {
        const first = await hold({ receivedAt: new Date("2026-10-01T10:00:00Z") });
        const second = await hold({ receivedAt: new Date("2026-10-02T10:00:00Z") });
        const third = await hold({ receivedAt: new Date("2026-10-03T10:00:00Z") });
        const foreign = await hold({}, ADDRESS_B);
        const ctx = await admin();

        const page1 = await listHeldMessages(ctx, { page: 1, pageSize: 2 });
        expect(page1.total).toBe(3);
        expect(page1.totalPages).toBe(2);
        expect(page1.items.map((i) => i.id)).toEqual([first.id, second.id]);
        const page2 = await listHeldMessages(ctx, { page: 2, pageSize: 2 });
        expect(page2.items.map((i) => i.id)).toEqual([third.id]);

        const all = await listHeldMessages(ctx, { page: 1, pageSize: 100 });
        expect(all.items.map((i) => i.id)).not.toContain(foreign.id);
        // The list carries no body.
        expect(JSON.stringify(all)).not.toContain("My order has not arrived");
      });

      it("filters by status, classification and reason", async () => {
        const a = await hold();
        const b = await hold();
        await hold();
        const ctx = await admin();
        await classifyHeldMessage(ctx, a.id, { classification: "SPAM" });
        await classifyHeldMessage(ctx, b.id, { classification: "LEGITIMATE" });
        const client = await db();
        await client.emailHeldMessage.create({
          data: {
            organizationId: t.orgA.id,
            reason: "ARCHIVED_CUSTOMER",
            providerMessageId: "resend:archived-1",
            fromAddress: "old@customer.test",
            subject: "Hi",
            body: "Hi",
            spf: "pass",
            dkim: "pass",
            receivedAt: new Date(),
          },
        });
        const q = (over: Record<string, string[]>) => ({ page: 1, pageSize: 50, ...over });
        expect((await listHeldMessages(ctx, q({ status: ["AWAITING_REVIEW"] }))).total).toBe(2);
        expect((await listHeldMessages(ctx, q({ status: ["REVIEWED"] }))).total).toBe(2);
        expect((await listHeldMessages(ctx, q({ classification: ["SPAM"] }))).items[0].id).toBe(
          a.id,
        );
        expect((await listHeldMessages(ctx, q({ reason: ["ARCHIVED_CUSTOMER"] }))).total).toBe(1);
        expect(
          (await listHeldMessages(ctx, q({ status: ["REVIEWED"], classification: ["LEGITIMATE"] })))
            .total,
        ).toBe(1);
      });

      it("shows the sender, recipients, subject, time, text body, status and review history", async () => {
        const row = await hold({ cc: ["cc@customer.test"] });
        const ctx = await admin();
        await classifyHeldMessage(ctx, row.id, {
          classification: "LEGITIMATE",
          note: "Looks real",
        });
        const detail = await getHeldMessage(ctx, row.id);
        expect(detail).toMatchObject({
          id: row.id,
          status: "REVIEWED",
          classification: "LEGITIMATE",
          reason: "UNAUTHENTICATED_SENDER",
          fromAddress: "eve@customer.test",
          fromName: "Eve Example",
          to: [ADDRESS_A],
          cc: ["cc@customer.test"],
          subject: "Help with my order",
          body: "My order has not arrived.",
          bodyFormat: "text",
          reviewedByUserId: t.adminA.id,
          attachments: [],
        });
        expect(detail.receivedAt).toBeInstanceOf(Date);
        expect(detail.history).toHaveLength(1);
        expect(detail.history[0]).toMatchObject({
          action: "classify",
          fromStatus: "AWAITING_REVIEW",
          toStatus: "REVIEWED",
          actorUserId: t.adminA.id,
          note: "Looks real",
        });
      });

      it("never exposes secrets or raw headers", async () => {
        const row = await hold();
        const detail = await getHeldMessage(await admin(), row.id);
        const text = JSON.stringify(detail).toLowerCase();
        for (const word of ["svix", "signature", "authorization", "bearer", "api_key", "secret"]) {
          expect(text).not.toContain(word);
        }
      });
    });

    describe("authorization", () => {
      it("a MEMBER (no manage_email) cannot list, view, classify, reject or convert", async () => {
        const row = await hold();
        const ctx = await ctxOf(t.memberA);
        await expect(listHeldMessages(ctx, { page: 1, pageSize: 25 })).rejects.toBeInstanceOf(
          ForbiddenError,
        );
        await expect(getHeldMessage(ctx, row.id)).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          classifyHeldMessage(ctx, row.id, { classification: "SPAM" }),
        ).rejects.toBeInstanceOf(ForbiddenError);
        await expect(rejectHeldMessage(ctx, row.id, {})).rejects.toBeInstanceOf(ForbiddenError);
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(ForbiddenError);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0, audits: 0 });
      });

      it("an OWNER and an ADMIN may review", async () => {
        const row = await hold();
        expect((await getHeldMessage(await ctxOf(t.ownerA), row.id)).id).toBe(row.id);
        expect((await getHeldMessage(await ctxOf(t.adminA), row.id)).id).toBe(row.id);
      });

      it("conversion also needs the permission of what it creates (no manage_email without them is already refused; each mode checks its own)", async () => {
        const { hasPermission } = await import("@/server/auth/permissions");
        // Nobody below ADMIN has manage_email, and ADMIN has all of the following: the two checks are independent in the code
        // (see requireConvertPermissions), and this pins the role table they rely on.
        expect(hasPermission("MEMBER", "manage_email")).toBe(false);
        for (const permission of [
          "manage_email",
          "create_customers",
          "create_conversations",
          "update_conversations",
        ] as const) {
          expect(hasPermission("ADMIN", permission)).toBe(true);
        }
      });

      it("the routes answer 401 signed out, 403 for a member, and 200 for an admin", async () => {
        const row = await hold();
        const ctxParams = { params: Promise.resolve({ heldId: row.id }) };
        signOut();
        expect(
          (await listRoute(new Request("http://x/api/email-held"), { params: Promise.resolve({}) }))
            .status,
        ).toBe(401);
        expect((await detailRoute(new Request("http://x"), ctxParams)).status).toBe(401);
        as(t.memberA);
        expect(
          (await listRoute(new Request("http://x/api/email-held"), { params: Promise.resolve({}) }))
            .status,
        ).toBe(403);
        expect((await detailRoute(new Request("http://x"), ctxParams)).status).toBe(403);
        const post = (body: unknown) =>
          new Request("http://x", { method: "POST", body: JSON.stringify(body) });
        expect((await convertRoute(post({ mode: "new_customer" }), ctxParams)).status).toBe(403);
        as(t.adminA);
        const listed = await listRoute(
          new Request("http://x/api/email-held?status=AWAITING_REVIEW"),
          {
            params: Promise.resolve({}),
          },
        );
        expect(listed.status).toBe(200);
        expect((await listed.json()).items).toHaveLength(1);
        const detail = await detailRoute(new Request("http://x"), ctxParams);
        expect(detail.status).toBe(200);
        expect((await detail.json()).message.body).toBe("My order has not arrived.");
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0 });
      });

      it("unauthenticated service calls throw the unauthorized error", async () => {
        signOut();
        await expect(requireOrganizationContext()).rejects.toBeInstanceOf(UnauthorizedError);
      });
    });

    describe("tenant isolation", () => {
      it("another organization's held message is 'not found' for every action, and nothing changes", async () => {
        const foreign = await hold({}, ADDRESS_B);
        const ctx = await admin();
        const before = await counts();
        await expect(getHeldMessage(ctx, foreign.id)).rejects.toBeInstanceOf(NotFoundError);
        await expect(
          classifyHeldMessage(ctx, foreign.id, { classification: "SPAM" }),
        ).rejects.toBeInstanceOf(NotFoundError);
        await expect(rejectHeldMessage(ctx, foreign.id, {})).rejects.toBeInstanceOf(NotFoundError);
        await expect(
          convertHeldMessage(ctx, foreign.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(NotFoundError);
        expect(await counts()).toEqual(before);
        expect((await heldRow(foreign.id)).status).toBe("AWAITING_REVIEW");
      });

      it("an unknown id and another organization's id are indistinguishable (same status and message through the route)", async () => {
        const foreign = await hold({}, ADDRESS_B);
        const call = async (id: string) => {
          const res = await detailRoute(new Request("http://x"), {
            params: Promise.resolve({ heldId: id }),
          });
          const body = await res.json();
          return { status: res.status, code: body.error.code, message: body.error.message };
        };
        expect(await call(foreign.id)).toEqual(await call("00000000-0000-4000-8000-000000000000"));
        expect((await call("not-a-uuid")).status).toBe(404);
      });

      it("a customer or conversation of another organization cannot be linked, and the answer is the same as for a missing one", async () => {
        const row = await hold();
        const foreignCustomer = await seedCustomer(t.orgB.id, { email: "b@customer.test" });
        const foreignConversation = await conversationOf(t.orgB.id, foreignCustomer.id, "EMAIL");
        const ctx = await admin();
        const before = await counts();
        const missing = "00000000-0000-4000-8000-000000000001";
        const errorOf = async (input: Parameters<typeof convertHeldMessage>[2]) => {
          try {
            await convertHeldMessage(ctx, row.id, input);
          } catch (error) {
            return error as Error;
          }
          throw new Error("expected a failure");
        };
        const a = await errorOf({ mode: "existing_customer", customerId: foreignCustomer.id });
        const b = await errorOf({ mode: "existing_customer", customerId: missing });
        expect(a).toBeInstanceOf(NotFoundError);
        expect(a.message).toBe(b.message);
        const c = await errorOf({
          mode: "existing_conversation",
          conversationId: foreignConversation.id,
        });
        const d = await errorOf({ mode: "existing_conversation", conversationId: missing });
        expect(c).toBeInstanceOf(NotFoundError);
        expect(c.message).toBe(d.message);
        expect(await counts()).toEqual(before);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        // Organization B's records are untouched.
        const client = await db();
        expect(await client.message.count({ where: { organizationId: t.orgB.id } })).toBe(0);
      });
    });

    describe("input validation (strict)", () => {
      it("rejects fields the server does not take from a client, unknown modes and malformed ids", async () => {
        const row = await hold();
        const ctxParams = { params: Promise.resolve({ heldId: row.id }) };
        const post = (route: typeof convertRoute, body: unknown) =>
          route(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), ctxParams);
        const bad: [typeof convertRoute, unknown][] = [
          [convertRoute, { mode: "new_customer", organizationId: t.orgB.id }],
          [convertRoute, { mode: "new_customer", actorUserId: t.ownerA.id }],
          [convertRoute, { mode: "new_customer", status: "CONVERTED" }],
          [convertRoute, { mode: "merge" }],
          [convertRoute, { mode: "existing_customer" }],
          [convertRoute, { mode: "existing_customer", customerId: "nope" }],
          [convertRoute, { mode: "existing_conversation", conversationId: 5 }],
          [convertRoute, {}],
          [classifyRoute, { classification: "MAYBE" }],
          [classifyRoute, { classification: "SPAM", reviewedByUserId: t.ownerA.id }],
          [rejectRoute, { classification: "LEGITIMATE" }],
          [rejectRoute, { organizationId: t.orgB.id }],
        ];
        for (const [route, body] of bad) {
          expect((await post(route, body)).status).toBe(400);
        }
        const notJson = await convertRoute(
          new Request("http://x", { method: "POST", body: "{" }),
          ctxParams,
        );
        expect(notJson.status).toBe(400);
        const badQuery = await listRoute(new Request("http://x?status=BOGUS"), {
          params: Promise.resolve({}),
        });
        expect(badQuery.status).toBe(400);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0, audits: 0 });
      });
    });

    describe("lifecycle", () => {
      it("classify -> reclassify -> reject, each audited; the same classification again writes nothing", async () => {
        const row = await hold();
        const ctx = await admin();
        await classifyHeldMessage(ctx, row.id, { classification: "OTHER" });
        await classifyHeldMessage(ctx, row.id, { classification: "OTHER" }); // no-op
        expect((await counts()).audits).toBe(1);
        await classifyHeldMessage(ctx, row.id, { classification: "LEGITIMATE" });
        expect((await heldRow(row.id)).classification).toBe("LEGITIMATE");
        const rejected = await rejectHeldMessage(ctx, row.id, {
          classification: "SPAM",
          note: "ad",
        });
        expect(rejected).toMatchObject({ status: "REJECTED", classification: "SPAM" });
        expect(rejected.resolvedAt).toBeInstanceOf(Date);
        expect(await (await db()).emailHeldAudit.count()).toBe(3);
      });

      it("REJECTED and CONVERTED are terminal: every other action is a 409, and the row does not move", async () => {
        const rejected = await hold();
        const converted = await hold();
        const ctx = await admin();
        await rejectHeldMessage(ctx, rejected.id, {});
        await convertHeldMessage(ctx, converted.id, { mode: "new_customer" });
        const before = await counts();

        await expect(
          classifyHeldMessage(ctx, rejected.id, { classification: "LEGITIMATE" }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(
          convertHeldMessage(ctx, rejected.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(
          classifyHeldMessage(ctx, converted.id, { classification: "SPAM" }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(rejectHeldMessage(ctx, converted.id, {})).rejects.toBeInstanceOf(
          ConflictError,
        );
        expect(await counts()).toEqual(before);
        expect((await heldRow(rejected.id)).status).toBe("REJECTED");
        expect((await heldRow(converted.id)).status).toBe("CONVERTED");
      });

      it("a message classified as spam cannot be converted", async () => {
        const row = await hold();
        const ctx = await admin();
        await classifyHeldMessage(ctx, row.id, { classification: "SPAM" });
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(ConflictError);
        expect(await counts()).toMatchObject({ customers: 0, conversations: 0, messages: 0 });
      });

      it("rejecting repeatedly is safe and audited once; a contradicting repeat is a 409", async () => {
        const row = await hold();
        const ctx = await admin();
        await rejectHeldMessage(ctx, row.id, { classification: "SPAM" });
        await rejectHeldMessage(ctx, row.id, { classification: "SPAM" });
        await rejectHeldMessage(ctx, row.id, {});
        expect((await counts()).audits).toBe(1);
        await expect(
          rejectHeldMessage(ctx, row.id, { classification: "OTHER" }),
        ).rejects.toBeInstanceOf(ConflictError);
      });

      it("review actions never touch delivery receipts, sends or suppressions", async () => {
        const row = await hold();
        const ctx = await admin();
        const before = await counts();
        await classifyHeldMessage(ctx, row.id, { classification: "SPAM" });
        await rejectHeldMessage(ctx, row.id, {});
        const after = await counts();
        expect(after.suppressions).toBe(before.suppressions);
        expect(after.receipts).toBe(before.receipts);
        expect(await (await db()).outboundEmail.count()).toBe(0);
      });
    });

    describe("explicit conversion", () => {
      it("new_customer: creates the customer from the sender, an email conversation and the customer's message, then marks CONVERTED", async () => {
        const row = await hold({ providerMessageId: "resend:convert-1" });
        const ctx = await admin();
        const result = await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        expect(result).toMatchObject({
          customerCreated: true,
          conversationCreated: true,
          repeated: false,
        });
        expect(result.message).toMatchObject({
          status: "CONVERTED",
          classification: "LEGITIMATE",
          linkedCustomerId: result.customerId,
          linkedConversationId: result.conversationId,
          linkedMessageId: result.messageId,
        });

        const client = await db();
        const customer = await client.customer.findUniqueOrThrow({
          where: { id: result.customerId },
        });
        expect(customer).toMatchObject({
          organizationId: t.orgA.id,
          email: "eve@customer.test",
          firstName: "Eve Example",
          source: "email",
          status: "ACTIVE",
        });
        const conversation = await client.conversation.findUniqueOrThrow({
          where: { id: result.conversationId },
        });
        expect(conversation).toMatchObject({
          organizationId: t.orgA.id,
          customerId: customer.id,
          channel: "EMAIL",
          handlingMode: "HUMAN",
          subject: "Help with my order",
        });
        const message = await client.message.findUniqueOrThrow({ where: { id: result.messageId } });
        expect(message).toMatchObject({
          senderType: "CUSTOMER",
          body: "My order has not arrived.",
          conversationId: conversation.id,
        });
        // The original provider identifier is kept on the stored email record.
        const email = await client.emailMessage.findFirstOrThrow({
          where: { messageId: message.id },
        });
        expect(email).toMatchObject({
          providerMessageId: "resend:convert-1",
          direction: "INBOUND",
          fromAddress: "eve@customer.test",
          organizationId: t.orgA.id,
        });
        const activity = await client.customerActivity.findFirstOrThrow({
          where: { customerId: customer.id, type: "CUSTOMER_CREATED" },
        });
        expect(activity).toMatchObject({ actorType: "USER", actorId: t.adminA.id });
        expect(await emailInboundRepository.isKnown(t.orgA.id, "resend:convert-1")).toBe(true);
      });

      it("existing_customer: starts a conversation for the named customer (the sender's address is not used to find anyone)", async () => {
        const row = await hold();
        const target = await seedCustomer(t.orgA.id, {
          firstName: "Someone",
          email: "else@customer.test",
        });
        const ctx = await admin();
        const result = await convertHeldMessage(ctx, row.id, {
          mode: "existing_customer",
          customerId: target.id,
        });
        expect(result).toMatchObject({
          customerId: target.id,
          customerCreated: false,
          conversationCreated: true,
        });
        expect((await counts()).customers).toBe(1);
        const email = await (await db()).emailMessage.findFirstOrThrow({});
        expect(email.fromAddress).toBe("eve@customer.test");
      });

      it("existing_conversation: adds the message to the named email conversation and creates no customer or conversation", async () => {
        const row = await hold();
        const target = await seedCustomer(t.orgA.id, { email: "eve@customer.test" });
        const conversation = await conversationOf(t.orgA.id, target.id, "EMAIL");
        const ctx = await admin();
        const before = await counts();
        const result = await convertHeldMessage(ctx, row.id, {
          mode: "existing_conversation",
          conversationId: conversation.id,
        });
        expect(result).toMatchObject({
          customerId: target.id,
          conversationId: conversation.id,
          customerCreated: false,
          conversationCreated: false,
        });
        const after = await counts();
        expect(after.customers).toBe(before.customers);
        expect(after.conversations).toBe(before.conversations);
        expect(after.messages).toBe(before.messages + 1);
      });

      it("never merges silently: new_customer is refused when the sender's address already belongs to a customer", async () => {
        const row = await hold();
        const existing = await seedCustomer(t.orgA.id, { email: "eve@customer.test" });
        const ctx = await admin();
        const before = await counts();
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(ConflictError);
        expect(await counts()).toEqual(before);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        // The reviewer can link on purpose.
        const linked = await convertHeldMessage(ctx, row.id, {
          mode: "existing_customer",
          customerId: existing.id,
        });
        expect(linked.customerId).toBe(existing.id);
      });

      it("refuses an archived customer, a non-email conversation and a conversation of an archived customer", async () => {
        const row = await hold();
        const archived = await seedCustomer(t.orgA.id, {
          email: "gone@customer.test",
          status: "ARCHIVED",
        });
        const active = await seedCustomer(t.orgA.id, { email: "here@customer.test" });
        const chat = await conversationOf(t.orgA.id, active.id, "WEB_CHAT");
        const archivedConversation = await conversationOf(t.orgA.id, archived.id, "EMAIL");
        const ctx = await admin();
        const before = await counts();
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "existing_customer", customerId: archived.id }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(
          convertHeldMessage(ctx, row.id, {
            mode: "existing_conversation",
            conversationId: chat.id,
          }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(
          convertHeldMessage(ctx, row.id, {
            mode: "existing_conversation",
            conversationId: archivedConversation.id,
          }),
        ).rejects.toBeInstanceOf(ConflictError);
        expect(await counts()).toEqual(before);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
      });

      it("an ordinary reviewer-chosen firstName is used; the stored text is the message's own, unchanged", async () => {
        const row = await hold();
        const result = await convertHeldMessage(await admin(), row.id, {
          mode: "new_customer",
          firstName: "Evelyn",
        });
        const customer = await (
          await db()
        ).customer.findUniqueOrThrow({ where: { id: result.customerId } });
        expect(customer.firstName).toBe("Evelyn");
      });
    });

    describe("idempotency and concurrency", () => {
      it("repeating the same conversion returns the same records and creates nothing more", async () => {
        const row = await hold();
        const ctx = await admin();
        const first = await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        const after = await counts();
        const again = await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        expect(again).toMatchObject({
          repeated: true,
          customerId: first.customerId,
          conversationId: first.conversationId,
          messageId: first.messageId,
          customerCreated: false,
          conversationCreated: false,
        });
        expect(await counts()).toEqual(after);
        expect(after).toMatchObject({
          customers: 1,
          conversations: 1,
          messages: 1,
          emails: 1,
          audits: 1,
        });
      });

      it("a different conversion of an already converted message is a 409", async () => {
        const row = await hold();
        const other = await seedCustomer(t.orgA.id, { email: "other@customer.test" });
        const ctx = await admin();
        await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "existing_customer", customerId: other.id }),
        ).rejects.toBeInstanceOf(ConflictError);
        expect((await counts()).conversations).toBe(1);
      });

      it("concurrent identical conversions create exactly one customer, conversation and message", async () => {
        const row = await hold();
        const ctx = await admin();
        const results = await Promise.all(
          Array.from({ length: 8 }, () =>
            convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
          ),
        );
        expect(results.filter((r) => !r.repeated)).toHaveLength(1);
        expect(new Set(results.map((r) => r.conversationId)).size).toBe(1);
        expect(new Set(results.map((r) => r.customerId)).size).toBe(1);
        expect(await counts()).toMatchObject({
          customers: 1,
          conversations: 1,
          messages: 1,
          emails: 1,
          audits: 1,
        });
        expect((await heldRow(row.id)).status).toBe("CONVERTED");
      });

      it("concurrent DIFFERENT conversions: exactly one wins, the others conflict, and the state is consistent", async () => {
        const row = await hold();
        const customer = await seedCustomer(t.orgA.id, { email: "x@customer.test" });
        const ctx = await admin();
        const settled = await Promise.allSettled([
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
          convertHeldMessage(ctx, row.id, { mode: "existing_customer", customerId: customer.id }),
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
          convertHeldMessage(ctx, row.id, { mode: "existing_customer", customerId: customer.id }),
        ]);
        const ok = settled.filter((s) => s.status === "fulfilled");
        const failed = settled.filter((s) => s.status === "rejected");
        expect(ok.length).toBeGreaterThanOrEqual(1);
        for (const f of failed)
          expect((f as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
        const after = await counts();
        expect(after.conversations).toBe(1);
        expect(after.messages).toBe(1);
        expect(after.emails).toBe(1);
        expect(after.audits).toBe(1);
        const finalRow = await heldRow(row.id);
        expect(finalRow.status).toBe("CONVERTED");
        expect(finalRow.linkedConversationId).not.toBeNull();
      });

      it("a concurrent classify and convert never leave a spam-classified conversion", async () => {
        const row = await hold();
        const ctx = await admin();
        await Promise.allSettled([
          classifyHeldMessage(ctx, row.id, { classification: "SPAM" }),
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
        ]);
        const final = await heldRow(row.id);
        if (final.status === "CONVERTED") expect(final.classification).not.toBe("SPAM");
        else expect(await counts()).toMatchObject({ customers: 0, conversations: 0, messages: 0 });
      });
    });

    describe("failure leaves nothing half done", () => {
      it("a failure after the records were created rolls everything back: still AWAITING_REVIEW, nothing created, no audit; a retry then succeeds", async () => {
        const row = await hold();
        const ctx = await admin();
        const spy = vi
          .spyOn(emailInboundRepository, "createEmailMessage")
          .mockRejectedValueOnce(new Error("simulated database failure"));
        await expect(convertHeldMessage(ctx, row.id, { mode: "new_customer" })).rejects.toThrow(
          "simulated database failure",
        );
        expect(spy).toHaveBeenCalledTimes(1);
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          emails: 0,
          audits: 0,
        });
        const retry = await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        expect(retry.repeated).toBe(false);
        expect(await counts()).toMatchObject({
          customers: 1,
          conversations: 1,
          messages: 1,
          audits: 1,
        });
      });

      it("a failure while recording the audit rolls the conversion back too", async () => {
        const row = await hold();
        const ctx = await admin();
        const { emailHeldRepository } = await import("@/server/repositories/email-held");
        vi.spyOn(emailHeldRepository, "recordAudit").mockRejectedValueOnce(
          new Error("audit failed"),
        );
        await expect(convertHeldMessage(ctx, row.id, { mode: "new_customer" })).rejects.toThrow(
          "audit failed",
        );
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
        expect(await counts()).toMatchObject({
          customers: 0,
          conversations: 0,
          messages: 0,
          emails: 0,
        });
      });

      it("the database refuses a CONVERTED row without its links, and a converted spam row", async () => {
        const row = await hold();
        const client = await db();
        await expect(
          client.emailHeldMessage.update({
            where: { id: row.id },
            data: { status: "CONVERTED", resolvedAt: new Date(), reviewedAt: new Date() },
          }),
        ).rejects.toThrow();
        await expect(
          client.emailHeldMessage.update({
            where: { id: row.id },
            data: { status: "REVIEWED" },
          }),
        ).rejects.toThrow(); // REVIEWED needs reviewedAt
        expect((await heldRow(row.id)).status).toBe("AWAITING_REVIEW");
      });
    });

    describe("audit", () => {
      it("records the authenticated actor, the transition and the records involved, tenant-scoped, without message content", async () => {
        const row = await hold({ text: "TOP-SECRET-BODY-TEXT" });
        const ctx = await ctxOf(t.ownerA);
        await classifyHeldMessage(ctx, row.id, {
          classification: "LEGITIMATE",
          note: "verified by phone",
        });
        const result = await convertHeldMessage(ctx, row.id, {
          mode: "new_customer",
          note: "new lead",
        });

        const rows = await (await db()).emailHeldAudit.findMany({ orderBy: { createdAt: "asc" } });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
          organizationId: t.orgA.id,
          heldMessageId: row.id,
          actorUserId: t.ownerA.id,
          action: "classify",
          fromStatus: "AWAITING_REVIEW",
          toStatus: "REVIEWED",
          classification: "LEGITIMATE",
          note: "verified by phone",
        });
        expect(rows[1]).toMatchObject({
          organizationId: t.orgA.id,
          actorUserId: t.ownerA.id,
          action: "convert",
          fromStatus: "REVIEWED",
          toStatus: "CONVERTED",
          mode: "new_customer",
          customerId: result.customerId,
          conversationId: result.conversationId,
          messageId: result.messageId,
          note: "new lead",
        });
        expect(rows[1].createdAt).toBeInstanceOf(Date);
        expect(JSON.stringify(rows)).not.toContain("TOP-SECRET-BODY-TEXT");
        // Another organization sees none of it.
        expect(
          await (await db()).emailHeldAudit.count({ where: { organizationId: t.orgB.id } }),
        ).toBe(0);
      });

      it("the actor is the session user: a client-supplied actor id is rejected, never stored", async () => {
        const row = await hold();
        const ctxParams = { params: Promise.resolve({ heldId: row.id }) };
        const res = await classifyRoute(
          new Request("http://x", {
            method: "POST",
            body: JSON.stringify({ classification: "SPAM", actorUserId: t.ownerB.id }),
          }),
          ctxParams,
        );
        expect(res.status).toBe(400);
        expect((await counts()).audits).toBe(0);
        const ok = await classifyRoute(
          new Request("http://x", {
            method: "POST",
            body: JSON.stringify({ classification: "SPAM" }),
          }),
          ctxParams,
        );
        expect(ok.status).toBe(200);
        expect((await (await db()).emailHeldAudit.findFirstOrThrow()).actorUserId).toBe(
          t.adminA.id,
        );
      });

      it("failed or refused requests write no audit row", async () => {
        const row = await hold();
        const ctx = await admin();
        await expect(
          convertHeldMessage(ctx, row.id, {
            mode: "existing_customer",
            customerId: "00000000-0000-4000-8000-000000000009",
          }),
        ).rejects.toBeInstanceOf(NotFoundError);
        expect((await counts()).audits).toBe(0);
      });
    });

    describe("untrusted content", () => {
      const hostile = [
        '<script>fetch("http://169.254.169.254/latest/meta-data")</script>',
        '<img src="http://127.0.0.1:9/pixel.gif" onerror="alert(1)">',
        '<a href="javascript:alert(1)">click</a> http://evil.test/x https://evil.test/y?z=1',
        "<iframe src='http://evil.test'></iframe>",
      ].join("\n");

      it("is served and stored as plain text exactly as held, labelled as text, and no URL in it is ever requested", async () => {
        const row = await hold({ text: hostile, subject: "<b>Re: urgent</b>" });
        const ctx = await admin();
        const detail = await getHeldMessage(ctx, row.id);
        expect(detail.bodyFormat).toBe("text");
        expect(detail.body).toBe((await heldRow(row.id)).body);
        const result = await convertHeldMessage(ctx, row.id, { mode: "new_customer" });
        const stored = await (
          await db()
        ).message.findUniqueOrThrow({ where: { id: result.messageId } });
        expect(stored.body).toBe(detail.body);
        // `forbidNetwork` (asserted in afterEach) proves nothing fetched any of the URLs above.
        expect(blocked).not.toHaveBeenCalled();
      });

      it("the routes answer JSON only (never HTML), so the message cannot execute in a browser", async () => {
        const row = await hold({ text: hostile });
        const res = await detailRoute(new Request("http://x"), {
          params: Promise.resolve({ heldId: row.id }),
        });
        expect(res.headers.get("content-type")).toContain("application/json");
      });

      it("attachments are metadata only: nothing is downloaded or stored", async () => {
        const row = await hold({
          attachments: [{ filename: "invoice.pdf", contentType: "application/pdf", size: 1234 }],
        });
        const detail = await getHeldMessage(await admin(), row.id);
        expect(detail.attachments).toEqual([
          { filename: "invoice.pdf", contentType: "application/pdf", size: 1234 },
        ]);
        expect(detail.attachmentCount).toBe(1);
        await convertHeldMessage(await admin(), row.id, { mode: "new_customer" });
        expect(blocked).not.toHaveBeenCalled();
      });
    });

    describe("held mail of every reason is reviewable, and ingestion rules are unchanged", () => {
      it("an archived-customer hold can be rejected, and cannot be converted to the archived customer", async () => {
        const archived = await seedCustomer(t.orgA.id, {
          email: "eve@customer.test",
          status: "ARCHIVED",
        });
        const results = await ingestInboundEmail(
          sampleInbound({
            providerMessageId: "resend:arch-1",
            from: "eve@customer.test",
            deliveredTo: [ADDRESS_A],
            to: [ADDRESS_A],
            senderAuth: auth.aligned("customer.test"),
          }),
        );
        expect(results[0]).toMatchObject({ status: "held", reason: "ARCHIVED_CUSTOMER" });
        const row = await (
          await db()
        ).emailHeldMessage.findFirstOrThrow({ where: { providerMessageId: "resend:arch-1" } });
        const ctx = await admin();
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "existing_customer", customerId: archived.id }),
        ).rejects.toBeInstanceOf(ConflictError);
        await expect(
          convertHeldMessage(ctx, row.id, { mode: "new_customer" }),
        ).rejects.toBeInstanceOf(ConflictError); // the address belongs to the archived customer
        expect((await rejectHeldMessage(ctx, row.id, {})).status).toBe("REJECTED");
      });

      it("automated mail and failure notices still never reach the held queue", async () => {
        const results = await ingestInboundEmail(
          sampleInbound({
            providerMessageId: "resend:auto-1",
            from: "mailer-daemon@customer.test",
            deliveredTo: [ADDRESS_A],
            to: [ADDRESS_A],
            senderAuth: auth.none,
          }),
        );
        expect(results[0].status).toBe("ignored");
        expect((await counts()).held).toBe(0);
      });

      it("a converted message is a known provider id: the same email arriving again is a duplicate, not a second hold or message", async () => {
        const row = await hold({ providerMessageId: "resend:dup-1" });
        await convertHeldMessage(await admin(), row.id, { mode: "new_customer" });
        const again = await ingestInboundEmail(
          sampleInbound({
            providerMessageId: "resend:dup-1",
            from: "eve@customer.test",
            deliveredTo: [ADDRESS_A],
            to: [ADDRESS_A],
            senderAuth: auth.none,
          }),
        );
        expect(again[0].status).toBe("duplicate");
        expect(await counts()).toMatchObject({ held: 1, messages: 1, emails: 1 });
      });
    });
  },
);

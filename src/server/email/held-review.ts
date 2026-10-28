import { isUniqueViolation } from "@/db/errors";
import { transaction } from "@/db/client";
import type {
  ClassifyHeldInput,
  ConvertHeldInput,
  ListHeldQuery,
  RejectHeldInput,
} from "@/features/email/schemas";
import type { EmailHeldClassification, EmailHeldStatus, Prisma } from "@/generated/prisma/client";
import { createLogger } from "@/lib/logger";
import type { OrganizationContext } from "@/server/auth/context";
import { AppError, ConflictError, NotFoundError } from "@/server/errors";
import { publishRecordedEvents, recordDomainEvent } from "@/server/events/outbox";
import { toPage, type Page } from "@/server/http/pagination";
import { metrics } from "@/server/observability/metrics";
import { customerActivitiesRepository } from "@/server/repositories/customer-activities";
import { customersRepository } from "@/server/repositories/customers";
import { conversationsRepository } from "@/server/repositories/conversations";
import { emailHeldRepository, type HeldConversionRow } from "@/server/repositories/email-held";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { persistMessageInTransaction } from "@/server/services/conversation-messages";
import { createConversationInTransaction } from "@/server/services/conversations";
import type { Actor } from "@/server/services/actors";
import { cleanSubject, displayFirstName } from "./inbound-content";

const log = createLogger("email-held-review");

/**
 * Staff review of held inbound email (Phase G).
 *
 * Authorization: everything needs `manage_email` (ADMIN and OWNER), for the CALLER'S OWN organization only (every query is keyed
 * by it; another organization's message, customer or conversation is "not found", exactly like one that does not exist).
 * Converting additionally needs the permission of what it creates or changes: `create_customers` and `create_conversations`
 * for a new customer, `create_conversations` for a new conversation of an existing customer, `update_conversations` to add the
 * message to an existing conversation.
 *
 * Lifecycle (the database also enforces the shape, see the migration's CHECK constraints):
 *
 *   AWAITING_REVIEW --classify--> REVIEWED --classify--> REVIEWED (re-classified)
 *   AWAITING_REVIEW | REVIEWED --reject--> REJECTED                      (terminal)
 *   AWAITING_REVIEW | REVIEWED --convert--> CONVERTED                    (terminal; never for SPAM)
 *
 * Viewing and classifying never create or link anything: only `convertHeldMessage`, called by a person, does. Repeating the
 * same request is safe (the result is the same and nothing is written twice); a request that contradicts the current state is a
 * 409. Every successful transition writes one append-only audit row in the same transaction.
 */

export type HeldAttachmentInfo = { filename: string; contentType: string; size: number };

export type HeldSummary = {
  id: string;
  reason: string;
  status: EmailHeldStatus;
  classification: EmailHeldClassification | null;
  fromAddress: string;
  fromName: string | null;
  subject: string;
  attachmentCount: number;
  receivedAt: Date;
  createdAt: Date;
  reviewedAt: Date | null;
  resolvedAt: Date | null;
  linkedCustomerId: string | null;
  linkedConversationId: string | null;
};

export type HeldHistoryEntry = {
  id: string;
  action: string;
  fromStatus: EmailHeldStatus;
  toStatus: EmailHeldStatus;
  classification: EmailHeldClassification | null;
  mode: string | null;
  actorUserId: string;
  customerId: string | null;
  conversationId: string | null;
  messageId: string | null;
  note: string | null;
  createdAt: Date;
};

export type HeldDetail = HeldSummary & {
  providerMessageId: string;
  to: string[];
  cc: string[];
  /** Plain text only (the platform never stores or serves the message's HTML). Show it as text, never as markup. */
  body: string;
  bodyFormat: "text";
  attachments: HeldAttachmentInfo[];
  senderAuth: { spf: string; dkim: string; detail: unknown };
  reviewedByUserId: string | null;
  linkedMessageId: string | null;
  history: HeldHistoryEntry[];
};

function attachmentsOf(value: unknown): HeldAttachmentInfo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): HeldAttachmentInfo[] => {
    if (typeof item !== "object" || item === null) return [];
    const { filename, contentType, size } = item as Record<string, unknown>;
    if (typeof filename !== "string" || typeof contentType !== "string") return [];
    return [{ filename, contentType, size: typeof size === "number" ? size : 0 }];
  });
}

function toSummary(row: {
  id: string;
  reason: string;
  status: EmailHeldStatus;
  classification: EmailHeldClassification | null;
  fromAddress: string;
  fromName: string | null;
  subject: string;
  attachments: unknown;
  receivedAt: Date;
  createdAt: Date;
  reviewedAt: Date | null;
  resolvedAt: Date | null;
  linkedCustomerId: string | null;
  linkedConversationId: string | null;
}): HeldSummary {
  return {
    id: row.id,
    reason: row.reason,
    status: row.status,
    classification: row.classification,
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    subject: row.subject,
    attachmentCount: attachmentsOf(row.attachments).length,
    receivedAt: row.receivedAt,
    createdAt: row.createdAt,
    reviewedAt: row.reviewedAt,
    resolvedAt: row.resolvedAt,
    linkedCustomerId: row.linkedCustomerId,
    linkedConversationId: row.linkedConversationId,
  };
}

async function loadDetail(organizationId: string, id: string): Promise<HeldDetail | null> {
  const row = await emailHeldRepository.findDetail(organizationId, id);
  if (!row) return null;
  const history = await emailHeldRepository.history(organizationId, id);
  return {
    ...toSummary(row),
    providerMessageId: row.providerMessageId,
    to: row.toAddresses,
    cc: row.ccAddresses,
    body: row.body,
    bodyFormat: "text",
    attachments: attachmentsOf(row.attachments),
    senderAuth: { spf: row.spf, dkim: row.dkim, detail: row.authDetail },
    reviewedByUserId: row.reviewedByUserId,
    linkedMessageId: row.linkedMessageId,
    history,
  };
}

async function requireDetail(organizationId: string, id: string): Promise<HeldDetail> {
  const detail = await loadDetail(organizationId, id);
  if (!detail) throw new NotFoundError("Held message not found");
  return detail;
}

export async function listHeldMessages(
  ctx: OrganizationContext,
  query: ListHeldQuery,
): Promise<Page<HeldSummary>> {
  ctx.require("manage_email");
  const { items, total } = await emailHeldRepository.list(
    ctx.organization.id,
    { status: query.status, classification: query.classification, reason: query.reason },
    query,
  );
  return toPage(items.map(toSummary), total, query);
}

export async function getHeldMessage(ctx: OrganizationContext, id: string): Promise<HeldDetail> {
  ctx.require("manage_email");
  return requireDetail(ctx.organization.id, id);
}

const TERMINAL: readonly EmailHeldStatus[] = ["CONVERTED", "REJECTED"];

function countReview(action: string, outcome: "applied" | "repeated") {
  metrics.increment("email_held_review_total", { action, outcome });
}

/** Records a classification (AWAITING_REVIEW or REVIEWED -> REVIEWED). Never creates or links anything. */
async function classifyHeldMessageUncounted(
  ctx: OrganizationContext,
  id: string,
  input: ClassifyHeldInput,
): Promise<HeldDetail> {
  ctx.require("manage_email");
  const organizationId = ctx.organization.id;
  const outcome = await transaction(async (tx) => {
    const row = await emailHeldRepository.lockForReview(organizationId, id, tx);
    if (!row) throw new NotFoundError("Held message not found");
    if (TERMINAL.includes(row.status)) {
      throw new ConflictError(`This message was already ${row.status.toLowerCase()}`);
    }
    // The same classification again is a no-op: no second audit row, no new reviewer.
    if (row.status === "REVIEWED" && row.classification === input.classification) {
      return "repeated" as const;
    }
    await emailHeldRepository.applyReview(
      organizationId,
      id,
      {
        status: "REVIEWED",
        classification: input.classification,
        reviewedByUserId: ctx.user.id,
        resolved: false,
      },
      new Date(),
      tx,
    );
    await emailHeldRepository.recordAudit(
      {
        organizationId,
        heldMessageId: id,
        actorUserId: ctx.user.id,
        action: "classify",
        fromStatus: row.status,
        toStatus: "REVIEWED",
        classification: input.classification,
        note: input.note ?? null,
      },
      tx,
    );
    return "applied" as const;
  });
  countReview("classify", outcome);
  if (outcome === "applied") {
    log.info({ organizationId, actorId: ctx.user.id, heldMessageId: id }, "held email classified");
  }
  return requireDetail(organizationId, id);
}

/** Rejects a message (AWAITING_REVIEW or REVIEWED -> REJECTED, terminal). Nothing is created; the message is kept as evidence. */
async function rejectHeldMessageUncounted(
  ctx: OrganizationContext,
  id: string,
  input: RejectHeldInput,
): Promise<HeldDetail> {
  ctx.require("manage_email");
  const organizationId = ctx.organization.id;
  const outcome = await transaction(async (tx) => {
    const row = await emailHeldRepository.lockForReview(organizationId, id, tx);
    if (!row) throw new NotFoundError("Held message not found");
    if (row.status === "CONVERTED") throw new ConflictError("This message was already converted");
    if (row.status === "REJECTED") {
      // A retry of the same decision is fine; a different classification of a closed message is not.
      if (input.classification && input.classification !== row.classification) {
        throw new ConflictError("This message was already rejected");
      }
      return "repeated" as const;
    }
    const classification = input.classification ?? row.classification ?? "OTHER";
    await emailHeldRepository.applyReview(
      organizationId,
      id,
      { status: "REJECTED", classification, reviewedByUserId: ctx.user.id, resolved: true },
      new Date(),
      tx,
    );
    await emailHeldRepository.recordAudit(
      {
        organizationId,
        heldMessageId: id,
        actorUserId: ctx.user.id,
        action: "reject",
        fromStatus: row.status,
        toStatus: "REJECTED",
        classification,
        note: input.note ?? null,
      },
      tx,
    );
    return "applied" as const;
  });
  countReview("reject", outcome);
  if (outcome === "applied") {
    log.info({ organizationId, actorId: ctx.user.id, heldMessageId: id }, "held email rejected");
  }
  return requireDetail(organizationId, id);
}

export type ConvertResult = {
  message: HeldDetail;
  customerId: string;
  conversationId: string;
  messageId: string;
  customerCreated: boolean;
  conversationCreated: boolean;
  /** True when this request found the message already converted the same way and changed nothing. */
  repeated: boolean;
};

function requireConvertPermissions(ctx: OrganizationContext, input: ConvertHeldInput) {
  ctx.require("manage_email");
  if (input.mode === "new_customer") {
    ctx.require("create_customers");
    ctx.require("create_conversations");
  } else if (input.mode === "existing_customer") {
    ctx.require("create_conversations");
  } else {
    ctx.require("update_conversations");
  }
}

/** Is a CONVERTED message already the result of exactly this request? Then repeating it is a no-op. */
async function isSameConversion(
  organizationId: string,
  row: HeldConversionRow,
  input: ConvertHeldInput,
  db: Prisma.TransactionClient,
): Promise<boolean> {
  const mode = await emailHeldRepository.convertMode(organizationId, row.id, db);
  if (mode !== input.mode) return false;
  if (input.mode === "existing_customer") return row.linkedCustomerId === input.customerId;
  if (input.mode === "existing_conversation") {
    return row.linkedConversationId === input.conversationId;
  }
  return true;
}

/**
 * The ONLY path that turns a held message into a customer, conversation or message, and only for an explicit request by an
 * authorized person. One transaction takes the organization's inbound lock (the one inbound ingestion takes, so a conversion
 * and an arriving email never interleave) and the message's row lock, validates every referenced record IN THIS ORGANIZATION,
 * creates or links the records through the same services inbound mail uses, stores the message with its email record, and only
 * then marks the held message CONVERTED, with the audit row. Any failure rolls all of it back: the message stays as it was.
 *
 * It never merges: a new customer is refused when the sender's address already belongs to a customer (the reviewer must then
 * link to that customer on purpose), and an archived customer is never written to.
 */
async function convertHeldMessageUncounted(
  ctx: OrganizationContext,
  id: string,
  input: ConvertHeldInput,
): Promise<ConvertResult> {
  requireConvertPermissions(ctx, input);
  const organizationId = ctx.organization.id;
  const userId = ctx.user.id;

  let done;
  try {
    done = await transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`email-inbound:${organizationId}`}, 0))`;
      const row = await emailHeldRepository.lockForReview(organizationId, id, tx);
      if (!row) throw new NotFoundError("Held message not found");

      if (row.status === "CONVERTED") {
        if (!(await isSameConversion(organizationId, row, input, tx))) {
          throw new ConflictError("This message was already converted differently");
        }
        return { kind: "repeated" as const, row };
      }
      if (row.status === "REJECTED") throw new ConflictError("This message was rejected");
      if (row.classification === "SPAM") {
        throw new ConflictError("A message classified as spam cannot be converted");
      }

      const from = row.fromAddress;
      let customerId: string;
      let customerCreated = false;
      const events: Awaited<ReturnType<typeof recordDomainEvent>>[] = [];

      if (input.mode === "new_customer") {
        // The sender's address does not decide who the customer is: if a customer already has it, the reviewer chooses
        // to link to them explicitly. Nothing is merged silently.
        if (await customersRepository.findByEmailForRouting(organizationId, from, tx)) {
          throw new ConflictError(
            "A customer with this email address already exists. Link the message to that customer instead.",
          );
        }
        const created = await customersRepository.create(
          organizationId,
          {
            externalId: null,
            firstName: input.firstName ?? displayFirstName(row.fromName, from),
            lastName: null,
            email: from,
            phone: null,
            company: null,
            jobTitle: null,
            source: "email",
            status: "ACTIVE",
          },
          tx,
        );
        await customerActivitiesRepository.record(
          organizationId,
          created.id,
          {
            type: "CUSTOMER_CREATED",
            title: "Customer created from a reviewed email",
            metadata: { source: "email_review" },
            actorType: "USER",
            actorId: userId,
          },
          tx,
        );
        events.push(
          await recordDomainEvent(tx, {
            organizationId,
            actorUserId: userId,
            type: "customer.created",
            data: { customerId: created.id, status: "ACTIVE", company: null, source: "email" },
          }),
        );
        customerId = created.id;
        customerCreated = true;
      } else if (input.mode === "existing_customer") {
        const customer = await customersRepository.findById(organizationId, input.customerId, tx);
        if (!customer) throw new NotFoundError("Customer not found");
        if (customer.status === "ARCHIVED") {
          throw new ConflictError("Archived customers cannot start new conversations");
        }
        customerId = customer.id;
      } else {
        const state = await conversationsRepository.findState(
          organizationId,
          input.conversationId,
          tx,
        );
        if (!state) throw new NotFoundError("Conversation not found");
        // Email is only added to email conversations, and never to an archived customer's.
        if (state.channel !== "EMAIL") {
          throw new ConflictError("Messages can only be added to an email conversation");
        }
        const customer = await customersRepository.findById(organizationId, state.customerId, tx);
        if (!customer) throw new NotFoundError("Conversation not found");
        if (customer.status === "ARCHIVED") {
          throw new ConflictError("This conversation belongs to an archived customer");
        }
        customerId = customer.id;
      }

      let conversationId: string;
      let conversationCreated = false;
      if (input.mode === "existing_conversation") {
        conversationId = input.conversationId;
      } else {
        const created = await createConversationInTransaction(tx, {
          organizationId,
          actor: { kind: "user", userId },
          // Email conversations are always handled by people.
          handlingMode: "HUMAN",
          input: {
            customerId,
            subject: cleanSubject(row.subject),
            priority: "NORMAL",
            channel: "EMAIL",
          },
        });
        events.push(created.event);
        conversationId = created.conversation.id;
        conversationCreated = true;
      }

      // The message is the customer's. The reviewer is the actor of the conversation events; the stored message itself
      // is, as for every inbound email, a customer message.
      const actor: Actor = { kind: "user", userId };
      const persisted = await persistMessageInTransaction(tx, {
        organizationId,
        actor,
        conversationId,
        input: { body: row.body, type: "MESSAGE", from: "CUSTOMER" },
      });
      events.push(...persisted.events);

      await emailInboundRepository.createEmailMessage(
        {
          organizationId,
          conversationId,
          messageId: persisted.message.id,
          direction: "INBOUND",
          providerMessageId: row.providerMessageId,
          rfcMessageId: row.rfcMessageId,
          inReplyTo: row.inReplyTo,
          references: row.references,
          fromAddress: from,
          fromName: row.fromName,
          toAddresses: row.toAddresses,
          ccAddresses: row.ccAddresses,
          subject: row.subject,
          spf: row.spf,
          dkim: row.dkim,
          authDetail: row.authDetail as Prisma.InputJsonValue,
          attachments: row.attachments as Prisma.InputJsonValue,
          receivedAt: row.receivedAt,
        },
        tx,
      );

      const classification = row.classification ?? "LEGITIMATE";
      await emailHeldRepository.applyReview(
        organizationId,
        id,
        {
          status: "CONVERTED",
          classification,
          reviewedByUserId: userId,
          resolved: true,
          links: { customerId, conversationId, messageId: persisted.message.id },
        },
        new Date(),
        tx,
      );
      await emailHeldRepository.recordAudit(
        {
          organizationId,
          heldMessageId: id,
          actorUserId: userId,
          action: "convert",
          fromStatus: row.status,
          toStatus: "CONVERTED",
          classification,
          mode: input.mode,
          customerId,
          conversationId,
          messageId: persisted.message.id,
          note: input.note ?? null,
        },
        tx,
      );
      return {
        kind: "converted" as const,
        customerId,
        conversationId,
        messageId: persisted.message.id,
        customerCreated,
        conversationCreated,
        events,
      };
    });
  } catch (error) {
    // A concurrent staff action created the same customer (the address is unique per organization) between our check and
    // our insert: the transaction was rolled back, nothing was linked, and the reviewer may try again.
    if (isUniqueViolation(error)) {
      throw new ConflictError(
        "The records changed while converting. Review the message and retry.",
      );
    }
    throw error;
  }

  if (done.kind === "repeated") {
    countReview("convert", "repeated");
    return {
      message: await requireDetail(organizationId, id),
      customerId: done.row.linkedCustomerId!,
      conversationId: done.row.linkedConversationId!,
      messageId: done.row.linkedMessageId!,
      customerCreated: false,
      conversationCreated: false,
      repeated: true,
    };
  }

  countReview("convert", "applied");
  log.info(
    {
      organizationId,
      actorId: userId,
      heldMessageId: id,
      mode: input.mode,
      conversationId: done.conversationId,
      newCustomer: done.customerCreated,
    },
    "held email converted",
  );
  // Announcing (realtime, automations) is best effort after the commit: the events are durable in the outbox, and a failure here
  // must never turn a stored conversion into a failed request.
  try {
    await publishRecordedEvents(done.events);
  } catch (error) {
    log.error(
      { organizationId, err: error instanceof Error ? error.name : "unknown" },
      "announcing a converted held email failed",
    );
  }
  return {
    message: await requireDetail(organizationId, id),
    customerId: done.customerId,
    conversationId: done.conversationId,
    messageId: done.messageId,
    customerCreated: done.customerCreated,
    conversationCreated: done.conversationCreated,
    repeated: false,
  };
}

/**
 * Counts a refused request (a 4xx: not permitted, not found, conflict) or an unexpected failure by action, so operators can tell
 * review and conversion problems from normal use. Labels are codes only; the successful outcomes are counted where they happen.
 */
async function counted<T>(action: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    metrics.increment("email_held_review_total", {
      action,
      outcome: error instanceof AppError ? "refused" : "error",
    });
    throw error;
  }
}

export const classifyHeldMessage = (
  ctx: OrganizationContext,
  id: string,
  input: ClassifyHeldInput,
) => counted("classify", () => classifyHeldMessageUncounted(ctx, id, input));
export const rejectHeldMessage = (ctx: OrganizationContext, id: string, input: RejectHeldInput) =>
  counted("reject", () => rejectHeldMessageUncounted(ctx, id, input));
export const convertHeldMessage = (ctx: OrganizationContext, id: string, input: ConvertHeldInput) =>
  counted("convert", () => convertHeldMessageUncounted(ctx, id, input));

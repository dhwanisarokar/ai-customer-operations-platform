import { getDb, transaction } from "@/db/client";
import type {
  EmailDeliveryLevel,
  EmailDeliveryNegative,
  EmailReceiptType,
} from "@/generated/prisma/client";
import {
  reduceOutcome,
  type DeliveryOutcome,
  type DeliveryReceipt,
  type ReceiptType,
  type SendCandidate,
} from "@/server/email/delivery-events";

/**
 * Persistence of delivery receipts (Phase A).
 *
 * Tenant rule: the ONLY cross-tenant read is `findSendsByProviderMessageId`, which is how a receipt finds the send it is
 * about (the provider's message id is global to the platform's single provider account) and returns just ids. Everything
 * after it acts on `(id, organizationId)` of the MATCHED send; the organization of a receipt is never taken from a payload.
 *
 * Concurrency rule: receipts for one send are applied one at a time (a transaction-scoped advisory lock keyed by the send
 * id), so the read-fold-write of the outcome cannot lose an update. The lock is taken on a key of its own, not on the send
 * row, so it never blocks the send state machine (claims, retries, lease extensions), which this file never touches: only
 * the four `delivery*` columns are written, never `status`, `attempts`, `retries` or `providerMessageId`.
 */

const TYPE: Record<ReceiptType, EmailReceiptType> = {
  accepted: "ACCEPTED",
  delivered: "DELIVERED",
  bounced: "BOUNCED",
  rejected: "REJECTED",
  complained: "COMPLAINED",
};

const LEVEL_FROM_DB: Record<EmailDeliveryLevel, DeliveryOutcome["level"]> = {
  NONE: "none",
  ACCEPTED: "accepted",
  DELIVERED: "delivered",
  NEGATIVE: "negative",
};
const LEVEL_TO_DB: Record<DeliveryOutcome["level"], EmailDeliveryLevel> = {
  none: "NONE",
  accepted: "ACCEPTED",
  delivered: "DELIVERED",
  negative: "NEGATIVE",
};
const NEGATIVE_FROM_DB: Record<EmailDeliveryNegative, "bounced" | "rejected"> = {
  BOUNCED: "bounced",
  REJECTED: "rejected",
};
const NEGATIVE_TO_DB: Record<"bounced" | "rejected", EmailDeliveryNegative> = {
  bounced: "BOUNCED",
  rejected: "REJECTED",
};

export type AppliedReceipt =
  { status: "applied"; changed: boolean } | { status: "duplicate" } | { status: "send_missing" };

export const emailDeliveryRepository = {
  /** At most two matches are read: more than one is enough to know the correlation is ambiguous. */
  async findSendsByProviderMessageId(
    providerMessageId: string,
  ): Promise<(SendCandidate & { conversationId: string; messageId: string })[]> {
    return getDb().outboundEmail.findMany({
      where: { providerMessageId },
      select: {
        id: true,
        organizationId: true,
        providerMessageId: true,
        conversationId: true,
        messageId: true,
      },
      take: 2,
    });
  },

  /**
   * Stores the receipt and folds it into the send's outcome, atomically. A receipt whose `eventId` was stored before is
   * a duplicate and changes nothing. The receipt is stored even when it does not change the outcome (audit trail).
   */
  async applyReceipt(
    send: { id: string; organizationId: string },
    receipt: DeliveryReceipt,
  ): Promise<AppliedReceipt> {
    return transaction(async (tx): Promise<AppliedReceipt> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`email-delivery:${send.id}`}, 0))`;

      const known = await tx.emailDeliveryEvent.findUnique({
        where: { eventId: receipt.eventId },
        select: { id: true },
      });
      if (known) return { status: "duplicate" };

      const current = await tx.outboundEmail.findFirst({
        where: { id: send.id, organizationId: send.organizationId },
        select: { deliveryLevel: true, deliveryNegative: true, complained: true },
      });
      if (!current) return { status: "send_missing" };

      const before: DeliveryOutcome = {
        level: LEVEL_FROM_DB[current.deliveryLevel],
        negative: current.deliveryNegative ? NEGATIVE_FROM_DB[current.deliveryNegative] : null,
        complained: current.complained,
      };
      const { next, changed } = reduceOutcome(before, receipt);

      await tx.emailDeliveryEvent.create({
        data: {
          organizationId: send.organizationId,
          outboundEmailId: send.id,
          eventId: receipt.eventId,
          providerMessageId: receipt.providerMessageId,
          type: TYPE[receipt.type],
          code: receipt.code,
          occurredAt: receipt.occurredAt,
          changedOutcome: changed,
        },
      });
      if (changed) {
        await tx.outboundEmail.updateMany({
          where: { id: send.id, organizationId: send.organizationId },
          data: {
            deliveryLevel: LEVEL_TO_DB[next.level],
            deliveryNegative: next.negative ? NEGATIVE_TO_DB[next.negative] : null,
            complained: next.complained,
            deliveryUpdatedAt: new Date(),
          },
        });
      }
      return { status: "applied", changed };
    });
  },
};

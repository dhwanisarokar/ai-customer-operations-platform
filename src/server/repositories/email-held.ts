import { getDb, type Db } from "@/db/client";
import type {
  EmailHeldClassification,
  EmailHeldStatus,
  EmailHoldReason,
  Prisma,
} from "@/generated/prisma/client";

/**
 * Tenant rule: EVERY function takes `organizationId` and puts it in the WHERE clause (or the written row). Another
 * organization's held message is simply "not found". Audit rows are only ever INSERTED, in the same transaction as the
 * change they record.
 */

const summarySelect = {
  id: true,
  reason: true,
  status: true,
  classification: true,
  fromAddress: true,
  fromName: true,
  subject: true,
  attachments: true,
  receivedAt: true,
  createdAt: true,
  reviewedAt: true,
  resolvedAt: true,
  linkedCustomerId: true,
  linkedConversationId: true,
} as const;

const detailSelect = {
  ...summarySelect,
  providerMessageId: true,
  toAddresses: true,
  ccAddresses: true,
  body: true,
  spf: true,
  dkim: true,
  authDetail: true,
  reviewedByUserId: true,
  linkedMessageId: true,
} as const;

export type HeldSummaryRow = Prisma.EmailHeldMessageGetPayload<{ select: typeof summarySelect }>;
export type HeldDetailRow = Prisma.EmailHeldMessageGetPayload<{ select: typeof detailSelect }>;

/** Everything the conversion needs from the stored message (read under the row lock). */
const conversionSelect = {
  ...detailSelect,
  rfcMessageId: true,
  inReplyTo: true,
  references: true,
} as const;
export type HeldConversionRow = Prisma.EmailHeldMessageGetPayload<{
  select: typeof conversionSelect;
}>;

export type HeldFilter = {
  status?: EmailHeldStatus[];
  classification?: EmailHeldClassification[];
  reason?: EmailHoldReason[];
};

export type ReviewChange = {
  status: EmailHeldStatus;
  classification: EmailHeldClassification | null;
  reviewedByUserId: string;
  resolved: boolean;
  links?: { customerId: string; conversationId: string; messageId: string };
};

export type HeldAuditInput = {
  organizationId: string;
  heldMessageId: string;
  actorUserId: string;
  action: "classify" | "reject" | "convert";
  fromStatus: EmailHeldStatus;
  toStatus: EmailHeldStatus;
  classification: EmailHeldClassification | null;
  mode?: string;
  customerId?: string;
  conversationId?: string;
  messageId?: string;
  note?: string | null;
};

export const emailHeldRepository = {
  async list(
    organizationId: string,
    filter: HeldFilter,
    { page, pageSize }: { page: number; pageSize: number },
    db: Db = getDb(),
  ): Promise<{ items: HeldSummaryRow[]; total: number }> {
    const where: Prisma.EmailHeldMessageWhereInput = {
      organizationId,
      ...(filter.status?.length ? { status: { in: filter.status } } : {}),
      ...(filter.classification?.length ? { classification: { in: filter.classification } } : {}),
      ...(filter.reason?.length ? { reason: { in: filter.reason } } : {}),
    };
    const [items, total] = await Promise.all([
      db.emailHeldMessage.findMany({
        where,
        select: summarySelect,
        // Oldest first: the queue is worked from the front, and a stable tiebreak keeps pages disjoint.
        orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.emailHeldMessage.count({ where }),
    ]);
    return { items, total };
  },

  findDetail(organizationId: string, id: string, db: Db = getDb()) {
    return db.emailHeldMessage.findFirst({ where: { id, organizationId }, select: detailSelect });
  },

  /**
   * Takes the row lock (`FOR UPDATE`) and returns the row, or null when it is not in this organization. Every review
   * action starts here, so two concurrent actions on one message are applied one after the other, each seeing the
   * other's result.
   */
  async lockForReview(
    organizationId: string,
    id: string,
    db: Prisma.TransactionClient,
  ): Promise<HeldConversionRow | null> {
    const locked = await db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "email_held_messages" WHERE "id" = ${id}::uuid AND "organizationId" = ${organizationId}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    return db.emailHeldMessage.findFirst({
      where: { id, organizationId },
      select: conversionSelect,
    });
  },

  async applyReview(
    organizationId: string,
    id: string,
    change: ReviewChange,
    now: Date,
    db: Prisma.TransactionClient,
  ): Promise<void> {
    const result = await db.emailHeldMessage.updateMany({
      where: { id, organizationId },
      data: {
        status: change.status,
        classification: change.classification,
        reviewedAt: now,
        reviewedByUserId: change.reviewedByUserId,
        resolvedAt: change.resolved ? now : null,
        ...(change.links
          ? {
              linkedCustomerId: change.links.customerId,
              linkedConversationId: change.links.conversationId,
              linkedMessageId: change.links.messageId,
            }
          : {}),
      },
    });
    if (result.count !== 1) throw new Error("held message review update affected no row");
  },

  async recordAudit(input: HeldAuditInput, db: Prisma.TransactionClient): Promise<void> {
    await db.emailHeldAudit.create({
      data: {
        organizationId: input.organizationId,
        heldMessageId: input.heldMessageId,
        actorUserId: input.actorUserId,
        action: input.action,
        fromStatus: input.fromStatus,
        toStatus: input.toStatus,
        classification: input.classification,
        mode: input.mode ?? null,
        customerId: input.customerId ?? null,
        conversationId: input.conversationId ?? null,
        messageId: input.messageId ?? null,
        note: input.note ?? null,
      },
    });
  },

  history(organizationId: string, heldMessageId: string, db: Db = getDb()) {
    return db.emailHeldAudit.findMany({
      where: { organizationId, heldMessageId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        action: true,
        fromStatus: true,
        toStatus: true,
        classification: true,
        mode: true,
        actorUserId: true,
        customerId: true,
        conversationId: true,
        messageId: true,
        note: true,
        createdAt: true,
      },
    });
  },

  /** The mode of the conversion that resolved this message (to tell a safe repeat from a different request). */
  async convertMode(organizationId: string, heldMessageId: string, db: Db = getDb()) {
    const row = await db.emailHeldAudit.findFirst({
      where: { organizationId, heldMessageId, action: "convert" },
      orderBy: { createdAt: "desc" },
      select: { mode: true },
    });
    return row?.mode ?? null;
  },
};

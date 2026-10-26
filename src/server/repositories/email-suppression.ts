import { getDb, type Db } from "@/db/client";
import type { EmailSuppressionReason } from "@/generated/prisma/client";

/**
 * Tenant rule: EVERY function takes `organizationId` and puts it in the WHERE clause (or the written row). The same address
 * in two organizations is two independent entries; nothing here can read, create or delete another organization's entry.
 *
 * Addresses are passed in already normalized (`normalizeEmailAddress`); the database also refuses anything that is not
 * lowercase and trimmed. Audit rows are only ever INSERTED, in the same transaction as the change they record.
 */

export type SuppressionRow = {
  id: string;
  address: string;
  reason: EmailSuppressionReason;
  createdAt: Date;
};

const select = { id: true, address: true, reason: true, createdAt: true } as const;

export const emailSuppressionRepository = {
  /** Is `address` suppressed for this organization right now? */
  async isSuppressed(organizationId: string, address: string, db: Db = getDb()): Promise<boolean> {
    const found = await db.emailSuppression.findUnique({
      where: { organizationId_address: { organizationId, address } },
      select: { id: true },
    });
    return found !== null;
  },

  list(organizationId: string, db: Db = getDb()): Promise<SuppressionRow[]> {
    return db.emailSuppression.findMany({
      where: { organizationId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      select,
    });
  },

  /**
   * Adds an AUTOMATIC suppression from a receipt, once. Returns whether THIS call created it: an existing entry is left as it
   * is (its first reason stays) and writes no audit row, so a second receipt, a concurrent one or a different send to the same
   * address changes nothing. The insert is `ON CONFLICT DO NOTHING`, so exactly one of any number of racing callers creates it
   * and writes the audit row.
   */
  async suppressFromReceipt(
    input: {
      organizationId: string;
      address: string;
      reason: EmailSuppressionReason;
      outboundEmailId: string;
      eventId: string;
    },
    db: Db,
  ): Promise<boolean> {
    const created = await db.emailSuppression.createMany({
      data: [
        {
          organizationId: input.organizationId,
          address: input.address,
          reason: input.reason,
          outboundEmailId: input.outboundEmailId,
          eventId: input.eventId,
        },
      ],
      skipDuplicates: true,
    });
    if (created.count !== 1) return false;
    await db.emailSuppressionAudit.create({
      data: {
        organizationId: input.organizationId,
        address: input.address,
        action: "suppressed",
        reason: input.reason,
        eventId: input.eventId,
      },
    });
    return true;
  },

  /**
   * Removes ONE entry of THIS organization and records who did it and why. Returns false when the entry does not exist in this
   * organization (unknown id, another organization's id, or already lifted): nothing is written then.
   */
  async lift(
    input: { organizationId: string; id: string; actorUserId: string; note: string },
    db: Db,
  ): Promise<boolean> {
    const entry = await db.emailSuppression.findFirst({
      where: { id: input.id, organizationId: input.organizationId },
      select,
    });
    if (!entry) return false;
    // The delete is the arbiter: of two concurrent lifts only one removes the row, and only that one writes the audit row.
    const removed = await db.emailSuppression.deleteMany({
      where: { id: entry.id, organizationId: input.organizationId },
    });
    if (removed.count !== 1) return false;
    await db.emailSuppressionAudit.create({
      data: {
        organizationId: input.organizationId,
        address: entry.address,
        action: "lifted",
        reason: entry.reason,
        actorUserId: input.actorUserId,
        note: input.note,
      },
    });
    return true;
  },

  listAudits(organizationId: string, address: string, db: Db = getDb()) {
    return db.emailSuppressionAudit.findMany({
      where: { organizationId, address },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  },
};

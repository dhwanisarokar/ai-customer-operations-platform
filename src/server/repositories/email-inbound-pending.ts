import { getDb, transaction, type Db } from "@/db/client";

/**
 * The quarantine of authentic inbound notifications received while the inbound gate was closed (see `email/inbound-reconcile.ts`).
 * Global like the replay ledger, deliberately: a row holds only the provider's opaque email id and the single-use notification key
 * (no address, no content, no tenant: the recipient is unknown until the message is fetched, and that happens only after the gate
 * opens). Every claim is a conditional update, so any number of workers can run the reconciler.
 */

/** created / exists: a PENDING pointer holds the notification; reconciled / failed: it already ended (never "quarantined" again); full: NOT recorded. */
export type QuarantineResult = "created" | "exists" | "reconciled" | "failed" | "full";

export type PendingClaim = {
  id: string;
  replayKey: string;
  providerRef: string;
  createdAt: Date;
  attempts: number;
};

export const emailInboundPendingRepository = {
  /**
   * Durably records the notification. "exists": this very notification is already quarantined and still pending (a provider retry);
   * "reconciled" / "failed": it already ended, so the caller must not claim it is waiting; "full": the bound on open rows was reached
   * and NOTHING was recorded, so the caller must not acknowledge the notification. The count-then-insert runs under one global
   * transaction-scoped advisory lock, so the bound is exact however many requests arrive at once.
   */
  async quarantine(
    input: { replayKey: string; providerRef: string; reason: string },
    maxOpen: number,
  ): Promise<QuarantineResult> {
    return transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('email-inbound-quarantine', 0))`;
      const existing = await tx.emailInboundPending.findUnique({
        where: { replayKey: input.replayKey },
        select: { status: true },
      });
      if (existing) {
        return existing.status === "PENDING"
          ? "exists"
          : existing.status === "FAILED"
            ? "failed"
            : "reconciled";
      }
      if ((await tx.emailInboundPending.count({ where: { status: "PENDING" } })) >= maxOpen) {
        return "full";
      }
      await tx.emailInboundPending.create({ data: input });
      return "created";
    });
  },

  /** Leases up to `limit` due rows (oldest first) for `leaseMs` and counts the attempt. A row another worker leased first is skipped. */
  async claimDue(now: Date, limit: number, leaseMs: number, db: Db = getDb()) {
    const candidates = await db.emailInboundPending.findMany({
      where: { status: "PENDING", OR: [{ leasedUntil: null }, { leasedUntil: { lte: now } }] },
      orderBy: { createdAt: "asc" },
      take: limit,
      select: { id: true },
    });
    const claimed: PendingClaim[] = [];
    for (const { id } of candidates) {
      const won = await db.emailInboundPending.updateMany({
        where: {
          id,
          status: "PENDING",
          OR: [{ leasedUntil: null }, { leasedUntil: { lte: now } }],
        },
        data: { attempts: { increment: 1 }, leasedUntil: new Date(now.getTime() + leaseMs) },
      });
      if (won.count !== 1) continue;
      const row = await db.emailInboundPending.findUniqueOrThrow({
        where: { id },
        select: { id: true, replayKey: true, providerRef: true, createdAt: true, attempts: true },
      });
      claimed.push(row);
    }
    return claimed;
  },

  /** Not done yet: stays PENDING and is not claimable before `retryAt`. */
  async defer(id: string, retryAt: Date, db: Db = getDb()): Promise<void> {
    await db.emailInboundPending.updateMany({
      where: { id, status: "PENDING" },
      data: { leasedUntil: retryAt },
    });
  },

  /** Ends the row (only a PENDING one). False when it was already resolved (by a redelivered notification or another worker). */
  async resolve(
    id: string,
    status: "RECONCILED" | "FAILED",
    reason: string,
    now: Date,
    db: Db = getDb(),
  ): Promise<boolean> {
    const result = await db.emailInboundPending.updateMany({
      where: { id, status: "PENDING" },
      data: { status, reason, resolvedAt: now, leasedUntil: null },
    });
    return result.count === 1;
  },

  /**
   * The notification reached its end through the ledger (by the reconciler, or by the normal path when the provider redelivered it
   * after the gate opened): its pending row, if there is one, ends with the same verdict.
   */
  async resolveByReplayKey(
    replayKey: string,
    status: "RECONCILED" | "FAILED",
    reason: string,
    now: Date,
    db: Db = getDb(),
  ): Promise<void> {
    await db.emailInboundPending.updateMany({
      where: { replayKey, status: "PENDING" },
      data: { status, reason, resolvedAt: now, leasedUntil: null },
    });
  },

  /** For the gauges: open rows, the age of the oldest and the rows that ended in failure in the last day (counts only). */
  async stats(now: Date, db: Db = getDb()) {
    const [pending, oldest, failed] = await Promise.all([
      db.emailInboundPending.count({ where: { status: "PENDING" } }),
      db.emailInboundPending.findFirst({
        where: { status: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
      db.emailInboundPending.count({
        where: { status: "FAILED", resolvedAt: { gte: new Date(now.getTime() - 24 * 3600_000) } },
      }),
    ]);
    return {
      pending,
      failed,
      oldestAgeSeconds: oldest
        ? Math.max(0, Math.floor((now.getTime() - oldest.createdAt.getTime()) / 1000))
        : 0,
    };
  },

  /** Retention of RESOLVED rows only. An open row is never deleted: that would be a silent loss. */
  async deleteResolvedBefore(before: Date, db: Db = getDb()): Promise<number> {
    const result = await db.emailInboundPending.deleteMany({
      where: { status: { not: "PENDING" }, resolvedAt: { lt: before } },
    });
    return result.count;
  },
};

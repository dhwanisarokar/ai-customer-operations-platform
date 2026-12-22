import { getDb } from "@/db/client";
import type { ConversationChannel } from "@/generated/prisma/client";

export type VolumeRow = { day: string; channel: ConversationChannel; total: number };

export async function dashboardSnapshot(organizationId: string, start: Date, now: Date) {
  const db = getDb();
  const [active, volume, recent] = await Promise.all([
    db.conversation.groupBy({
      by: ["assignedToUserId", "status", "priority"],
      where: { organizationId, status: { in: ["OPEN", "PENDING"] } },
      _count: { _all: true },
    }),
    // Prisma stores createdAt as a UTC timestamp without time zone. Only return daily totals.
    db.$queryRaw<
      VolumeRow[]
    >`SELECT to_char("createdAt", 'YYYY-MM-DD') AS day, channel, count(*)::int AS total
 FROM conversations
 WHERE "organizationId" = ${organizationId}::uuid
 AND "createdAt" >= ${start}::timestamp AND "createdAt" <= ${now}::timestamp
 GROUP BY 1, 2`,
    db.conversation.findMany({
      where: { organizationId },
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      take: 5,
      select: {
        id: true,
        subject: true,
        status: true,
        lastMessageAt: true,
        customer: { select: { firstName: true, lastName: true } },
      },
    }),
  ]);
  return { active, volume, recent };
}

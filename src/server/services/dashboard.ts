import type { OrganizationContext } from "@/server/auth/context";
import { dashboardSnapshot } from "@/server/repositories/dashboard";
import { listMembers } from "./memberships";

export async function getDashboard(ctx: OrganizationContext, now = new Date()) {
  ctx.require("view_conversations");
  ctx.require("view_members");
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - 29);
  const [{ active, volume, recent }, members] = await Promise.all([
    dashboardSnapshot(ctx.organization.id, start, now),
    listMembers(ctx),
  ]);
  const counts = { open: 0, pending: 0, unassigned: 0, high: 0 };
  const assigned = new Map<string, number>();
  for (const row of active) {
    const count = row._count._all;
    counts[row.status === "OPEN" ? "open" : "pending"] += count;
    if (row.priority === "HIGH" || row.priority === "URGENT") counts.high += count;
    const id = row.assignedToUserId;
    if (!id) counts.unassigned += count;
    else assigned.set(id, (assigned.get(id) ?? 0) + count);
  }
  const workload = members
    .map((m) => ({ userId: m.userId, name: m.name || m.email, total: assigned.get(m.userId) ?? 0 }))
    .sort((a, b) => b.total - a.total);
  return { counts, recent, workload, volume, now };
}

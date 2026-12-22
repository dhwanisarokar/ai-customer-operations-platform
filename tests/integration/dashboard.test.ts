import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { requireOrganizationContext } from "@/server/auth/context";
import { getDashboard } from "@/server/services/dashboard";
import { listConversations } from "@/server/services/conversations";
import { parseInboxParams } from "@/features/conversations/inbox-params";
import { seedConversation, setupConversationTenants } from "../helpers/conversations";
import { describeDb, disconnectDatabase, resetDatabase } from "../helpers/db";
import { as } from "../helpers/tenants";
vi.mock("@/server/auth/identity", async () => (await import("../helpers/mocks")).identityMock);
vi.mock(
  "@/server/auth/active-organization",
  async () => (await import("../helpers/mocks")).activeOrganizationMock,
);

describeDb("Dashboard", () => {
  beforeEach(async () => {
    await resetDatabase();
  });
  afterAll(disconnectDatabase);
  it("matches inbox filters and excludes foreign records, resolved workload and old volume", async () => {
    const t = await setupConversationTenants();
    const now = new Date("2026-12-21T16:00:00Z");
    await seedConversation(t.orgB.id, t.customerB.id, {
      subject: "Foreign",
      createdAt: now,
      priority: "URGENT",
    });
    as(t.memberA);
    const ctx = await requireOrganizationContext(t.orgA.id);
    const empty = await getDashboard(ctx, now);
    expect(empty.recent).toEqual([]);
    expect(empty.volume).toEqual([]);
    expect(empty.workload.every((m) => m.total === 0)).toBe(true);
    await seedConversation(t.orgA.id, t.customerA.id, { priority: "URGENT", createdAt: now });
    await seedConversation(t.orgA.id, t.customerA.id, {
      status: "PENDING",
      priority: "HIGH",
      assignedToUserId: t.memberA.id,
      createdAt: new Date("2026-11-22T00:00:00Z"),
    });
    await seedConversation(t.orgA.id, t.customerA.id, {
      assignedToUserId: t.memberA.id,
      createdAt: new Date("2026-11-21T23:59:59.999Z"),
    });
    await seedConversation(t.orgA.id, t.customerA.id, {
      status: "RESOLVED",
      priority: "URGENT",
      createdAt: now,
    });
    const result = await getDashboard(ctx, now);
    expect(result.counts).toEqual({ open: 2, pending: 1, high: 2, unassigned: 1 });
    for (const [view, count] of Object.entries(result.counts)) {
      const inbox = await listConversations(ctx, parseInboxParams({ view }).query);
      expect(count).toBe(inbox.total);
    }
    expect(result.workload[0]).toMatchObject({ userId: t.memberA.id, total: 2 });
    expect(result.workload).toHaveLength(4);
    expect(result.recent).toHaveLength(4);
    expect(result.recent.some((r) => r.subject === "Foreign")).toBe(false);
    expect(result.volume).toHaveLength(2);
    expect(result.volume).toEqual(
      expect.arrayContaining([
        { day: "2026-11-22", channel: "IN_APP", total: 1 },
        { day: "2026-12-21", channel: "IN_APP", total: 2 },
      ]),
    );
  });
});

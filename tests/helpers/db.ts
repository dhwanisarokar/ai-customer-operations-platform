import { describe } from "vitest";
import type { Role } from "@/server/auth/permissions";

/**
 * Integration tests need a real PostgreSQL with all migrations applied. Provide it via
 * TEST_DATABASE_URL (docker compose up -d, then DATABASE_URL=... npm run db:deploy). Without it
 * the integration suites are skipped; they are never faked.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

if (TEST_DATABASE_URL) {
  // The helpers below TRUNCATE tables. Refuse anything that is not clearly a throwaway database,
  // so pointing this at a real (e.g. development or hosted) database fails loudly instead.
  const databaseName = new URL(TEST_DATABASE_URL).pathname.slice(1);
  if (!/test/i.test(databaseName)) {
    throw new Error(
      `Refusing to run integration tests against database "${databaseName}": its name must contain "test".`,
    );
  }
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}

export async function resetDatabase() {
  const { getDb } = await import("@/db/client");
  // Truncating the roots cascades to every tenant-owned table. The email replay ledger and the worker heartbeat are global (they have no
  // organization), so it is listed explicitly.
  await getDb().$executeRawUnsafe(
    `TRUNCATE TABLE "organizations", "users", "email_webhook_events", "email_inbound_pending", "worker_heartbeats" RESTART IDENTITY CASCADE`,
  );
}

export async function disconnectDatabase() {
  const { getDb } = await import("@/db/client");
  await getDb().$disconnect();
}

export async function createTestUser(label: string) {
  const { usersRepository } = await import("@/server/repositories/users");
  return usersRepository.create({
    authProviderId: `clerk_${label}`,
    email: `${label}@example.com`,
    name: label,
  });
}

/** Creates an organization through the real service; the user becomes its OWNER. */
export async function createTestOrganization(owner: { id: string }, name: string) {
  const { createOrganization } = await import("@/server/services/organizations");
  return createOrganization(owner as Parameters<typeof createOrganization>[0], { name });
}

export async function addTestMember(organizationId: string, userId: string, role: Role) {
  const { membershipsRepository } = await import("@/server/repositories/memberships");
  await membershipsRepository.create(organizationId, userId, role);
}

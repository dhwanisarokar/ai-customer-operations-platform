-- Phase B: organization-scoped email suppression. Additive only: one enum and two new tables, nothing existing is altered.
-- ASCII only (see src/migrations-ascii.test.ts).

-- CreateEnum
CREATE TYPE "EmailSuppressionReason" AS ENUM ('BOUNCE', 'COMPLAINT');

-- CreateTable
CREATE TABLE "email_suppressions" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "reason" "EmailSuppressionReason" NOT NULL,
    "outboundEmailId" UUID,
    "eventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_suppression_audits" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" "EmailSuppressionReason" NOT NULL,
    "eventId" TEXT,
    "actorUserId" UUID,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppression_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_suppressions_organizationId_address_key" ON "email_suppressions"("organizationId", "address");

-- CreateIndex
CREATE INDEX "email_suppression_audits_organizationId_createdAt_idx" ON "email_suppression_audits"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "email_suppression_audits_organizationId_address_createdAt_idx" ON "email_suppression_audits"("organizationId", "address", "createdAt");

-- AddForeignKey
ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_suppression_audits" ADD CONSTRAINT "email_suppression_audits_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---- Rules the service also enforces; the database holds even if it is bypassed ------------------------------------
-- The address is stored normalized (lowercase, trimmed, no angle brackets or spaces), so the unique key really is "one
-- entry per organization and mailbox".
ALTER TABLE "email_suppressions"
  ADD CONSTRAINT "email_suppressions_address_normalized"
    CHECK ("address" = lower(btrim("address")) AND char_length("address") BETWEEN 3 AND 320 AND "address" !~ '[[:space:][:cntrl:]<>]');

ALTER TABLE "email_suppression_audits"
  ADD CONSTRAINT "email_suppression_audits_action_valid" CHECK ("action" IN ('suppressed', 'lifted')),
  -- A suppression comes from a receipt (no person); a lift comes from a person with a reason (no receipt).
  ADD CONSTRAINT "email_suppression_audits_shape"
    CHECK (
      ("action" = 'suppressed' AND "eventId" IS NOT NULL AND "actorUserId" IS NULL AND "note" IS NULL)
      OR ("action" = 'lifted' AND "actorUserId" IS NOT NULL AND "eventId" IS NULL AND "note" IS NOT NULL AND char_length(btrim("note")) >= 10)
    ),
  ADD CONSTRAINT "email_suppression_audits_note_length" CHECK ("note" IS NULL OR char_length("note") <= 500);

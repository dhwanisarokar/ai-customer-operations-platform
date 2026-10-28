-- Phase G: held inbound email review workflow. Additive only: two enums, one table, new columns with defaults on email_held_messages.
-- ASCII only (see src/migrations-ascii.test.ts). Existing rows become AWAITING_REVIEW (a row that was already resolved, which no
-- code path could produce before this phase, becomes REJECTED so the lifecycle constraints below hold).

-- CreateEnum
CREATE TYPE "EmailHeldStatus" AS ENUM ('AWAITING_REVIEW', 'REVIEWED', 'CONVERTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "EmailHeldClassification" AS ENUM ('LEGITIMATE', 'SPAM', 'OTHER');

-- AlterTable
ALTER TABLE "email_held_messages" ADD COLUMN     "classification" "EmailHeldClassification",
ADD COLUMN     "linkedConversationId" UUID,
ADD COLUMN     "linkedCustomerId" UUID,
ADD COLUMN     "linkedMessageId" UUID,
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedByUserId" UUID,
ADD COLUMN     "status" "EmailHeldStatus" NOT NULL DEFAULT 'AWAITING_REVIEW';

-- CreateTable
CREATE TABLE "email_held_audits" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "heldMessageId" UUID NOT NULL,
    "actorUserId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" "EmailHeldStatus" NOT NULL,
    "toStatus" "EmailHeldStatus" NOT NULL,
    "classification" "EmailHeldClassification",
    "mode" TEXT,
    "customerId" UUID,
    "conversationId" UUID,
    "messageId" UUID,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_held_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_held_audits_organizationId_heldMessageId_createdAt_idx" ON "email_held_audits"("organizationId", "heldMessageId", "createdAt");

-- CreateIndex
CREATE INDEX "email_held_audits_organizationId_createdAt_idx" ON "email_held_audits"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "email_held_messages_organizationId_status_createdAt_idx" ON "email_held_messages"("organizationId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "email_held_audits" ADD CONSTRAINT "email_held_audits_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill (no-op on any database that never resolved a held message)
UPDATE "email_held_messages"
SET "status" = 'REJECTED', "reviewedAt" = "resolvedAt"
WHERE "resolvedAt" IS NOT NULL;

-- ---- Rules the service also enforces; the database holds even if it is bypassed ------------------------------------
-- Terminal states and resolvedAt go together.
ALTER TABLE "email_held_messages"
  ADD CONSTRAINT "email_held_status_resolved" CHECK (("status" IN ('CONVERTED', 'REJECTED')) = ("resolvedAt" IS NOT NULL));
-- Anything past AWAITING_REVIEW was reviewed by someone, at some time.
ALTER TABLE "email_held_messages"
  ADD CONSTRAINT "email_held_status_reviewed" CHECK ("status" = 'AWAITING_REVIEW' OR "reviewedAt" IS NOT NULL);
-- CONVERTED means the records exist and are named; nothing else carries links.
ALTER TABLE "email_held_messages"
  ADD CONSTRAINT "email_held_converted_links" CHECK (
    ("status" = 'CONVERTED' AND "linkedCustomerId" IS NOT NULL AND "linkedConversationId" IS NOT NULL AND "linkedMessageId" IS NOT NULL)
    OR ("status" <> 'CONVERTED' AND "linkedCustomerId" IS NULL AND "linkedConversationId" IS NULL AND "linkedMessageId" IS NULL)
  );
-- Spam is never turned into a customer or conversation.
ALTER TABLE "email_held_messages"
  ADD CONSTRAINT "email_held_spam_not_converted" CHECK (NOT ("status" = 'CONVERTED' AND "classification" = 'SPAM'));

ALTER TABLE "email_held_audits"
  ADD CONSTRAINT "email_held_audits_action" CHECK ("action" IN ('classify', 'reject', 'convert'));
ALTER TABLE "email_held_audits"
  ADD CONSTRAINT "email_held_audits_note_length" CHECK ("note" IS NULL OR char_length("note") <= 500);

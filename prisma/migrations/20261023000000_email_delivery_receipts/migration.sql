-- Phase A: persist provider delivery receipts. Additive only: three enums, one table, four columns on outbound_emails
-- (all with defaults or nullable, so existing rows are valid unchanged) and no change to the send state machine.
-- ASCII only (see src/migrations-ascii.test.ts).

-- CreateEnum
CREATE TYPE "EmailReceiptType" AS ENUM ('ACCEPTED', 'DELIVERED', 'BOUNCED', 'REJECTED', 'COMPLAINED');

-- CreateEnum
CREATE TYPE "EmailDeliveryLevel" AS ENUM ('NONE', 'ACCEPTED', 'DELIVERED', 'NEGATIVE');

-- CreateEnum
CREATE TYPE "EmailDeliveryNegative" AS ENUM ('BOUNCED', 'REJECTED');

-- AlterTable
ALTER TABLE "outbound_emails" ADD COLUMN "deliveryLevel" "EmailDeliveryLevel" NOT NULL DEFAULT 'NONE',
ADD COLUMN "deliveryNegative" "EmailDeliveryNegative",
ADD COLUMN "complained" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "deliveryUpdatedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "email_delivery_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "outboundEmailId" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "type" "EmailReceiptType" NOT NULL,
    "code" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedOutcome" BOOLEAN NOT NULL,

    CONSTRAINT "email_delivery_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_delivery_events_eventId_key" ON "email_delivery_events"("eventId");

-- CreateIndex
CREATE INDEX "email_delivery_events_outboundEmailId_receivedAt_idx" ON "email_delivery_events"("outboundEmailId", "receivedAt");

-- CreateIndex
CREATE INDEX "email_delivery_events_organizationId_receivedAt_idx" ON "email_delivery_events"("organizationId", "receivedAt");

-- AddForeignKey
ALTER TABLE "email_delivery_events" ADD CONSTRAINT "email_delivery_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_delivery_events" ADD CONSTRAINT "email_delivery_events_outboundEmailId_organizationId_fkey" FOREIGN KEY ("outboundEmailId", "organizationId") REFERENCES "outbound_emails"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---- Rules the service also enforces; the database holds even if it is bypassed ------------------------------------
ALTER TABLE "email_delivery_events"
  ADD CONSTRAINT "email_delivery_events_event_id_shape"
    CHECK (char_length("eventId") BETWEEN 1 AND 300 AND "eventId" !~ '[[:space:][:cntrl:]]'),
  ADD CONSTRAINT "email_delivery_events_provider_message_id_length"
    CHECK (char_length("providerMessageId") BETWEEN 1 AND 256),
  ADD CONSTRAINT "email_delivery_events_code_shape"
    CHECK ("code" IS NULL OR "code" ~ '^[a-z0-9_]{1,64}$');

-- The folded outcome is internally consistent: a negative kind exists exactly when the level is NEGATIVE.
ALTER TABLE "outbound_emails"
  ADD CONSTRAINT "outbound_emails_delivery_outcome_consistent"
    CHECK (("deliveryLevel" = 'NEGATIVE') = ("deliveryNegative" IS NOT NULL));

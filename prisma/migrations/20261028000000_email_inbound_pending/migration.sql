-- Phase H follow-up: durable quarantine of authentic inbound notifications received while the inbound gate was closed.
-- Additive only: one enum, one table. ASCII only (see src/migrations-ascii.test.ts). Holds no address, subject, body or tenant:
-- only the provider's opaque email id and the single-use notification key.

-- CreateEnum
CREATE TYPE "EmailPendingStatus" AS ENUM ('PENDING', 'RECONCILED', 'FAILED');

-- CreateTable
CREATE TABLE "email_inbound_pending" (
    "id" UUID NOT NULL,
    "replayKey" TEXT NOT NULL,
    "providerRef" TEXT NOT NULL,
    "status" "EmailPendingStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leasedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "email_inbound_pending_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_inbound_pending_replayKey_key" ON "email_inbound_pending"("replayKey");

-- CreateIndex
CREATE INDEX "email_inbound_pending_status_createdAt_idx" ON "email_inbound_pending"("status", "createdAt");

ALTER TABLE "email_inbound_pending"
  ADD CONSTRAINT "email_inbound_pending_reason_code"
    CHECK ("reason" ~ '^[a-z0-9_]{1,64}$'),
  ADD CONSTRAINT "email_inbound_pending_replay_key_length"
    CHECK (char_length("replayKey") BETWEEN 1 AND 300),
  ADD CONSTRAINT "email_inbound_pending_provider_ref_shape"
    CHECK ("providerRef" ~ '^[A-Za-z0-9_-]+$' AND char_length("providerRef") <= 256),
  ADD CONSTRAINT "email_inbound_pending_attempts_nonnegative"
    CHECK ("attempts" >= 0),
  -- A resolved row says when; an open one does not.
  ADD CONSTRAINT "email_inbound_pending_resolved_consistent"
    CHECK (("status" = 'PENDING') = ("resolvedAt" IS NULL));

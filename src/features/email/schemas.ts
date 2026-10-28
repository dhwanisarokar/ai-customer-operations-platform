import { z } from "zod";
import { csv, paginationSchema } from "@/lib/query-params";
import { MAX_LOCAL_PART_LENGTH } from "@/server/email/address";

/** Email settings input. Strict: organizationId, status, supportAddress... are rejected, never trusted. */

export const MAX_FROM_NAME_LENGTH = 80;

export const emailAddressInputSchema = z
  .object({
    localPart: z.string().trim().min(1, "Choose an address name").max(MAX_LOCAL_PART_LENGTH),
    fromName: z
      .string()
      .trim()
      .min(1, "Enter the name replies are sent from")
      .max(MAX_FROM_NAME_LENGTH),
  })
  .strict();
export type EmailAddressInput = z.output<typeof emailAddressInputSchema>;

export const emailEnabledSchema = z.object({ enabled: z.boolean() }).strict();

/** Why an administrator lifts a suppression. Strict; the reason is required and kept in the audit trail. */
export const liftSuppressionSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(10, "Explain why this address may be emailed again (at least 10 characters)")
      .max(500),
  })
  .strict();
export type LiftSuppressionInput = z.output<typeof liftSuppressionSchema>;

// ---- Held inbound mail: staff review (Phase G) ------------------------------------------------------------------------------
// Strict everywhere: an organization id, a staff id, a status or a customer id the server did not ask for is rejected.

export const HELD_STATUSES = ["AWAITING_REVIEW", "REVIEWED", "CONVERTED", "REJECTED"] as const;
export const HELD_CLASSIFICATIONS = ["LEGITIMATE", "SPAM", "OTHER"] as const;
export const HELD_REASONS = [
  "UNAUTHENTICATED_SENDER",
  "ARCHIVED_CUSTOMER",
  "AMBIGUOUS_THREAD",
  "THREAD_SENDER_MISMATCH",
] as const;

export const listHeldQuerySchema = paginationSchema.extend({
  status: csv(z.enum(HELD_STATUSES)).optional(),
  classification: csv(z.enum(HELD_CLASSIFICATIONS)).optional(),
  reason: csv(z.enum(HELD_REASONS)).optional(),
});
export type ListHeldQuery = z.output<typeof listHeldQuerySchema>;

const reviewNote = z.string().trim().min(1).max(500);

export const classifyHeldSchema = z
  .object({ classification: z.enum(HELD_CLASSIFICATIONS), note: reviewNote.optional() })
  .strict();
export type ClassifyHeldInput = z.output<typeof classifyHeldSchema>;

export const rejectHeldSchema = z
  .object({ classification: z.enum(["SPAM", "OTHER"]).optional(), note: reviewNote.optional() })
  .strict();
export type RejectHeldInput = z.output<typeof rejectHeldSchema>;

/**
 * The explicit choice of what to do with a message: create a customer from the sender (and a conversation), start a
 * conversation for a customer the reviewer names, or add the message to a conversation the reviewer names. Nothing is
 * inferred from the sender's address.
 */
export const convertHeldSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("new_customer"),
      firstName: z.string().trim().min(1).max(100).optional(),
      note: reviewNote.optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("existing_customer"),
      customerId: z.uuid(),
      note: reviewNote.optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal("existing_conversation"),
      conversationId: z.uuid(),
      note: reviewNote.optional(),
    })
    .strict(),
]);
export type ConvertHeldInput = z.output<typeof convertHeldSchema>;

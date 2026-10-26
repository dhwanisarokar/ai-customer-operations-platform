import { isUniqueViolation } from "@/db/errors";
import { createLogger } from "@/lib/logger";
import { metrics } from "@/server/observability/metrics";
import { emailDeliveryRepository } from "@/server/repositories/email-delivery";
import { correlateReceipt, deliveryReceiptSchema, type DeliveryReceipt } from "./delivery-events";
import { publishDeliveryChanged } from "./outbound";

const log = createLogger("email-delivery");

/**
 * What happened to one verified receipt.
 *  - `applied`: stored; `changed` says whether it moved the send's outcome (a duplicate-in-effect or a late "delivered"
 *    after a bounce is stored but changes nothing);
 *  - `duplicate`: this event id was stored before; nothing was done;
 *  - `unmatched`: no send has that provider message id (YET: the receipt can outrun the commit that records the id, or
 *    follow a recovery that learns it later). Nothing is stored, so the provider's retry can still succeed;
 *  - `quarantined`: it can never be applied (two sends share the id, the echoed send id disagrees, or the adapter produced
 *    a malformed receipt). Counted and logged with reasons only; never applied, never retried.
 */
export type ReceiptResult =
  | { status: "applied"; changed: boolean }
  | { status: "duplicate" }
  | { status: "unmatched" }
  | { status: "quarantined"; reason: "ambiguous" | "mismatch" | "invalid" | "send_missing" };

/**
 * Processes ONE receipt that the provider adapter already authenticated (signature, freshness) and the webhook already
 * checked against the replay ledger. The organization comes from the matched send, never from the receipt.
 */
export async function processDeliveryReceipt(input: DeliveryReceipt): Promise<ReceiptResult> {
  // Defense in depth: the adapter is the only producer, but a bug there must not store malformed data.
  const parsed = deliveryReceiptSchema.safeParse(input);
  if (!parsed.success) return quarantine("invalid");
  const receipt = parsed.data;

  const candidates = await emailDeliveryRepository.findSendsByProviderMessageId(
    receipt.providerMessageId,
  );
  const match = correlateReceipt(receipt, candidates);
  if (!match.ok) {
    if (match.reason === "unmatched") {
      metrics.increment("email_delivery_receipt_total", { result: "unmatched" });
      return { status: "unmatched" };
    }
    return quarantine(match.reason);
  }
  const send = candidates.find((candidate) => candidate.id === match.send.id)!;

  let applied;
  try {
    applied = await emailDeliveryRepository.applyReceipt(send, receipt);
  } catch (error) {
    // The same event id reached us twice at once (the unique key rejected the second): it is a duplicate.
    if (isUniqueViolation(error)) {
      metrics.increment("email_delivery_receipt_total", { result: "duplicate" });
      return { status: "duplicate" };
    }
    throw error;
  }
  if (applied.status === "send_missing") return quarantine("send_missing");
  if (applied.status === "duplicate") {
    metrics.increment("email_delivery_receipt_total", { result: "duplicate" });
    return { status: "duplicate" };
  }

  if (applied.suppressed) metrics.increment("email_suppression_total", { action: "created" });
  metrics.increment("email_delivery_receipt_total", {
    result: applied.changed ? "applied" : "applied_no_change",
    type: receipt.type,
  });
  if (applied.changed) await publishDeliveryChanged(send);
  return { status: "applied", changed: applied.changed };
}

function quarantine(
  reason: Extract<ReceiptResult, { status: "quarantined" }>["reason"],
): ReceiptResult {
  metrics.increment("email_delivery_receipt_total", { result: `quarantined_${reason}` });
  log.warn({ reason }, "a delivery receipt was quarantined");
  return { status: "quarantined", reason };
}

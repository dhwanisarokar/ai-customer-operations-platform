import { createLogger } from "@/lib/logger";
import { metrics } from "@/server/observability/metrics";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailInboundPendingRepository } from "@/server/repositories/email-inbound-pending";
import type { DeliveryReceipt } from "./delivery-events";
import { evidenceLevel } from "./sender-auth";
import { assessInboundAcceptance, emailAvailable, getEmailProvider } from "./index";
import { processDeliveryReceipt } from "./delivery-receipts";
import { ingestInboundEmail, type InboundResult } from "./inbound";
import { requiredLedgerRetentionDays } from "./replay-policy";

const log = createLogger("email-inbound");

/** The notification is a pointer, not the message: a body larger than this is not a real notification. */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export type WebhookResponse = {
  status: number;
  body: { status: string; results?: string[] };
};

/**
 * Handles one provider notification end to end, in this order:
 *
 *  1. the provider adapter authenticates the request (signature, freshness); anything else is rejected
 *     before any state is read or written. There is no bypass: the production provider is the only one
 *     that can be configured in production, and a request nobody signed never gets past here;
 *  2. a replayed notification (its single-use key was already consumed) is acknowledged without work;
 *  3. the message is fetched over the provider's AUTHENTICATED API (never trusted from the webhook body);
 *  4. it is ingested (see `ingestInboundEmail`);
 *  5. the key is recorded, so the same notification is never processed twice.
 *
 * HTTP semantics (what the provider does next): 2xx = done, do not retry (including duplicates, held and
 * ignored mail); 4xx = rejected, will not succeed on retry; 5xx = temporary, retry.
 *
 * A 2xx for `email.received` always means ONE of: already consumed (ledger), consumed now (ledger written after the message is
 * durable), intentionally ignored (ledger, coded reason), or durably quarantined while the inbound gate is closed (`quarantined`,
 * reconciled by `inbound-reconcile.ts`). Anything not durably recorded is a 5xx. Whether the provider retries a 5xx, and for how
 * long, is its documentation's claim and has NOT been verified against the real provider.
 */
export async function handleInboundWebhook(request: {
  headers: Record<string, string>;
  rawBody: string;
  now?: Date;
}): Promise<WebhookResponse> {
  const provider = getEmailProvider();
  // No provider or no platform domain configured: the endpoint does not exist for this deployment. (Without
  // the domain the loop protection could not work either, so nothing is processed.)
  if (!provider || !emailAvailable()) {
    metrics.increment("email_webhook_rejected_total", { reason: "not_configured" });
    return { status: 404, body: { status: "not_found" } };
  }

  if (Buffer.byteLength(request.rawBody, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
    metrics.increment("email_webhook_rejected_total", { reason: "too_large" });
    return { status: 413, body: { status: "too_large" } };
  }

  const verified = provider.verifyWebhook(request);
  if (!verified.ok) {
    log.warn({ reason: verified.reason }, "email webhook rejected");
    metrics.increment("email_webhook_rejected_total", { reason: verified.reason });
    return verified.reason === "malformed"
      ? { status: 400, body: { status: "malformed" } }
      : { status: 401, body: { status: "unauthorized" } };
  }

  // Verified but not actionable: acknowledged so the provider stops retrying; nothing is read or written.
  if (verified.kind === "ignored") return { status: 200, body: { status: "ignored" } };
  if (verified.kind === "delivery")
    return handleDeliveryReceipt(verified.event, verified.replayKey);

  // A notification that was already consumed is acknowledged whatever the gate says now (it is durably done).
  if (await emailInboundRepository.hasWebhookEvent(verified.replayKey)) {
    metrics.increment("email_webhook_replayed_total", { kind: "inbound" });
    return { status: 200, body: { status: "duplicate" } };
  }

  // Received mail is accepted in production only for a provider whose INBOUND behavior was verified (Phase H; sending being
  // verified does not open this). The request is authentic, but nothing is fetched or ingested while the gate is closed. It is
  // acknowledged ONLY after a pointer to it (the provider's email id, never content) is durably quarantined, so opening the gate
  // later can process it (`inbound-reconcile.ts`). If that cannot be recorded the answer is a failure, never a success: the
  // provider's retry is then the only copy. The check comes AFTER the signature, so an unsigned request still learns nothing.
  const acceptance = assessInboundAcceptance();
  if (acceptance && !acceptance.ok) {
    log.warn({ reason: acceptance.reason }, "inbound email refused: inbound is not verified");
    metrics.increment("email_inbound_refused_total", { reason: acceptance.reason });
    return quarantine(verified.replayKey, verified.providerRef, acceptance.reason);
  }

  const processed = await processInbound(provider, verified.replayKey, verified.providerRef);
  switch (processed.kind) {
    case "unavailable":
    case "deferred": // only with `deferLimits`, which the webhook never sets
      return { status: 503, body: { status: "unavailable" } };
    case "permanent":
      return { status: 200, body: { status: "ignored" } };
    case "done":
      return {
        status: 200,
        body: {
          status: processed.outcome.toLowerCase(),
          results: processed.results.map((r) => r.status),
        },
      };
  }
}

/** Upper bound on open quarantine rows. Beyond it nothing is recorded and the notification is NOT acknowledged. */
export const QUARANTINE_MAX_OPEN = 5000;

async function quarantine(
  replayKey: string,
  providerRef: string,
  reason: string,
): Promise<WebhookResponse> {
  // A database failure here propagates (500): the notification is neither recorded nor acknowledged.
  const result = await emailInboundPendingRepository.quarantine(
    { replayKey, providerRef, reason },
    QUARANTINE_MAX_OPEN,
  );
  if (result === "full") {
    log.error(
      "inbound quarantine is full: the notification was not recorded and is not acknowledged",
    );
    metrics.increment("email_inbound_quarantine_full_total");
    return { status: 503, body: { status: "quarantine_full" } };
  }
  // A pointer that already ended is not "waiting": a reconciled one is a duplicate, a failed one is unrecoverable (acknowledged, a
  // retry cannot help), and neither is claimed to be quarantined.
  if (result === "reconciled") return { status: 200, body: { status: "duplicate" } };
  if (result === "failed") return { status: 200, body: { status: "ignored" } };
  metrics.increment("email_inbound_quarantined_total", { reason, result });
  return { status: 200, body: { status: "quarantined" } };
}

export type ProcessedInbound =
  | { kind: "unavailable" }
  | { kind: "permanent"; reason: string }
  | {
      kind: "done";
      outcome: "PROCESSED" | "HELD" | "DUPLICATE" | "IGNORED";
      reason: string | null;
      results: InboundResult[];
    }
  /** Nothing consumed, to be tried again later: ingestion dropped it only because of a volume limit (reconciler only). */
  | { kind: "deferred"; reason: string };

/** Ingestion drops for these reasons are a capacity decision, not a verdict on the message. */
const DEFERRABLE_IGNORES = new Set<string>([
  "rate_limited_organization",
  "rate_limited_sender",
  "held_limit",
  "held_limit_reason",
]);

/**
 * Fetch -> ingest -> remember, for one notification already verified AND admitted by the gate. Shared by the webhook and the
 * reconciler, so a quarantined notification takes exactly the path a live one takes. Idempotent at every step: the ledger is
 * written last, and a crash anywhere before it only means the next run repeats work that ingestion deduplicates by the provider
 * message id (per organization). `deferLimits` (the reconciler) keeps a message that a volume limit would drop pending instead of
 * consuming it, because a backlog is flushed in a burst that the limits were never meant for.
 */
export async function processInbound(
  provider: NonNullable<ReturnType<typeof getEmailProvider>>,
  replayKey: string,
  providerRef: string,
  options: { deferLimits?: boolean } = {},
): Promise<ProcessedInbound> {
  const email = await provider.fetchInboundEmail(providerRef);
  if (!email) {
    // Not retrievable (yet, or any more), or the outcome is ambiguous. Nothing is recorded; the caller retries.
    log.warn("inbound email could not be fetched");
    metrics.increment("email_fetch_unavailable_total");
    return { kind: "unavailable" };
  }

  if ("permanent" in email) {
    // Authentic, but never ingestible: acknowledged (a retry cannot help), remembered, counted by reason only.
    metrics.increment("email_fetch_permanent_total", { reason: email.permanent });
    await recordConsumed(replayKey, "IGNORED", `fetch_${email.permanent}`);
    return { kind: "permanent", reason: `fetch_${email.permanent}` };
  }

  // Coarse evidence class of every fetched message (domains / provider verdicts only / none), so operators can see that sender
  // evidence is unavailable without reading a message.
  metrics.increment("email_sender_auth_evidence_total", {
    evidence: evidenceLevel(email.senderAuth, email.authVerdicts),
  });
  const results = await ingestInboundEmail(email);
  const summary = summarize(results);
  if (
    options.deferLimits &&
    summary.outcome === "IGNORED" &&
    summary.reason !== null &&
    DEFERRABLE_IGNORES.has(summary.reason)
  ) {
    return { kind: "deferred", reason: summary.reason };
  }
  await recordConsumed(replayKey, summary.outcome, summary.reason);
  return { kind: "done", outcome: summary.outcome, reason: summary.reason, results };
}

/** The ledger entry, and the quarantine row of the same notification (if one exists) is finished with it. */
async function recordConsumed(
  replayKey: string,
  outcome: "PROCESSED" | "HELD" | "DUPLICATE" | "IGNORED",
  reason: string | null,
): Promise<void> {
  await emailInboundRepository.recordWebhookEvent(replayKey, outcome, reason);
  // A fetch that can never succeed is a FAILED quarantine row; every other end (stored, held, duplicate, ignored by policy) is a
  // reconciled one. The ledger entry above carries the same coded reason.
  const failed = outcome === "IGNORED" && (reason?.startsWith("fetch_") ?? false);
  await emailInboundPendingRepository.resolveByReplayKey(
    replayKey,
    failed ? "FAILED" : "RECONCILED",
    reason ?? outcome.toLowerCase(),
    new Date(),
  );
}

/**
 * A verified delivery receipt: replay check, correlation with one of OUR sends, storage (see `delivery-receipts.ts`).
 * A receipt about a send we do not know yet is answered 503 and is NOT recorded in the ledger, so the provider's retry
 * can still apply it once the send's provider message id is stored. Receipts that can never be applied are
 * acknowledged (a retry would not help) and recorded as ignored.
 */
async function handleDeliveryReceipt(
  event: DeliveryReceipt,
  replayKey: string,
): Promise<WebhookResponse> {
  if (await emailInboundRepository.hasWebhookEvent(replayKey)) {
    metrics.increment("email_webhook_replayed_total", { kind: "delivery" });
    return { status: 200, body: { status: "duplicate" } };
  }
  const result = await processDeliveryReceipt(event);
  if (result.status === "unmatched") return { status: 503, body: { status: "unmatched" } };
  if (result.status === "quarantined") {
    await emailInboundRepository.recordWebhookEvent(
      replayKey,
      "IGNORED",
      `receipt_${result.reason}`,
    );
    return { status: 200, body: { status: "ignored" } };
  }
  const outcome = result.status === "applied" ? "PROCESSED" : "DUPLICATE";
  await emailInboundRepository.recordWebhookEvent(replayKey, outcome, null);
  return { status: 200, body: { status: outcome.toLowerCase() } };
}

function summarize(results: InboundResult[]) {
  if (results.some((r) => r.status === "processed")) {
    return { outcome: "PROCESSED" as const, reason: null };
  }
  if (results.some((r) => r.status === "held")) return { outcome: "HELD" as const, reason: null };
  if (results.every((r) => r.status === "duplicate")) {
    return { outcome: "DUPLICATE" as const, reason: null };
  }
  const ignored = results.find((r) => r.status === "ignored");
  return {
    outcome: "IGNORED" as const,
    reason: ignored?.status === "ignored" ? ignored.reason : null,
  };
}

/**
 * Replay-ledger retention. An entry only has to outlive the window in which the same notification could be
 * accepted again: the adapter's freshness window (minutes) plus the provider's retry horizon (hours to a few
 * days). After that a replay is refused as stale, and even a replay that got through would be deduplicated by
 * the stored `providerMessageId`. The default keeps 30 days, and a shorter retention than the floor is refused
 * so a misconfigured job can never weaken replay protection.
 */
export const WEBHOOK_EVENT_RETENTION_DAYS = 30;
export const WEBHOOK_EVENT_MIN_RETENTION_DAYS = 7;

/** Deletes expired ledger entries. Meant for a scheduled job (the platform has no scheduler yet). */
export async function purgeExpiredWebhookEvents(
  options: { olderThanDays?: number; now?: Date } = {},
): Promise<number> {
  const requested = options.olderThanDays ?? WEBHOOK_EVENT_RETENTION_DAYS;
  if (!Number.isFinite(requested) || requested < WEBHOOK_EVENT_MIN_RETENTION_DAYS) {
    throw new Error(
      `Replay ledger retention must be at least ${WEBHOOK_EVENT_MIN_RETENTION_DAYS} days`,
    );
  }
  // The configured provider's own replay facts raise the floor: the ledger must outlive twice the longest
  // span in which one of its notifications could be presented again (freshness window + retry horizon).
  const provider = getEmailProvider();
  const days = provider
    ? Math.max(requested, requiredLedgerRetentionDays(provider.replay))
    : requested;
  const now = options.now ?? new Date();
  const removed = await emailInboundRepository.deleteWebhookEventsBefore(
    new Date(now.getTime() - days * 24 * 3600_000),
  );
  if (removed > 0) log.info({ removed }, "expired email webhook events removed");
  return removed;
}

/**
 * Reads a request body but gives up as soon as it exceeds `maxBytes`, WITHOUT buffering the rest: an
 * unauthenticated caller can send a chunked body with no (or a false) Content-Length, so the limit has to be
 * enforced on the bytes actually read. Returns null when the body is too large.
 */
export async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

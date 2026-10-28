import { createLogger } from "@/lib/logger";
import { metrics } from "@/server/observability/metrics";
import { emailInboundRepository } from "@/server/repositories/email-inbound";
import { emailInboundPendingRepository } from "@/server/repositories/email-inbound-pending";
import { assessInboundAcceptance, emailAvailable, getEmailProvider } from "./index";
import { processInbound } from "./inbound-webhook";

const log = createLogger("email-inbound");

export const INBOUND_RECONCILE = {
  /** Notifications taken per pass (the worker runs a pass every minute): a backlog is flushed gently, never in one burst. */
  batch: 20,
  /** A claim is a lease: a worker that dies holding rows frees them after this. */
  leaseMs: 5 * 60_000,
  /** Retry spacing for a fetch that is not available yet: doubles from the base up to the cap. */
  backoffBaseMs: 60_000,
  backoffCapMs: 60 * 60_000,
  /**
   * Give up (FAILED, `expired`, counted, alerted) only on a notification that is older than this AND has been attempted at least
   * `minAttemptsBeforeExpiry` times. The age alone would count the time the gate was closed (possibly weeks) and expire a message
   * on its very first transient failure after opening; the attempts (spaced by the backoff cap, about a day of retrying) make
   * the give-up a conclusion drawn from retrying, never from waiting.
   */
  maxAgeMs: 14 * 24 * 3600_000,
  minAttemptsBeforeExpiry: 24,
} as const;

export type ReconcileResult = {
  /** Why nothing was attempted (the gate is still closed, or no provider is configured), or null for a normal pass. */
  skipped: "gate_closed" | "not_configured" | null;
  claimed: number;
  reconciled: number;
  failed: number;
  retrying: number;
};

/**
 * Processes notifications that were quarantined while the inbound gate was closed. It runs ONLY while the gate admits mail (the
 * same `assessInboundAcceptance` the webhook uses; it never bypasses or relaxes it), and each notification takes the same path as a
 * live one: fetch from the provider over its authenticated API, route by the trusted recipient configuration, ingest (held for review
 * like any inbound mail), write the replay ledger last. Idempotent and safe with any number of workers: claims are leases, ingestion
 * deduplicates by provider message id per organization, and the ledger is unique per notification.
 *
 * Nothing here can create mail from the quarantine row itself (it holds no content). A message the provider no longer serves
 * (documented: one received over quota; otherwise unverified) cannot be recovered and ends as FAILED with a coded reason.
 */
export async function reconcilePendingInbound(
  options: { now?: Date; limit?: number } = {},
): Promise<ReconcileResult> {
  const now = options.now ?? new Date();
  const result: ReconcileResult = {
    skipped: null,
    claimed: 0,
    reconciled: 0,
    failed: 0,
    retrying: 0,
  };
  const provider = getEmailProvider();
  if (!provider || !emailAvailable()) return { ...result, skipped: "not_configured" };
  const acceptance = assessInboundAcceptance();
  if (acceptance && !acceptance.ok) return { ...result, skipped: "gate_closed" };

  const claims = await emailInboundPendingRepository.claimDue(
    now,
    options.limit ?? INBOUND_RECONCILE.batch,
    INBOUND_RECONCILE.leaseMs,
  );
  result.claimed = claims.length;

  for (const claim of claims) {
    try {
      // Consumed meanwhile (the provider redelivered it after the gate opened): done, nothing to fetch.
      if (await emailInboundRepository.hasWebhookEvent(claim.replayKey)) {
        await emailInboundPendingRepository.resolve(
          claim.id,
          "RECONCILED",
          "already_consumed",
          now,
        );
        metrics.increment("email_inbound_reconciled_total", { outcome: "already_consumed" });
        result.reconciled++;
        continue;
      }
      const processed = await processInbound(provider, claim.replayKey, claim.providerRef, {
        deferLimits: true,
      });
      if (processed.kind === "done") {
        metrics.increment("email_inbound_reconciled_total", {
          outcome: processed.outcome.toLowerCase(),
        });
        result.reconciled++;
      } else if (processed.kind === "permanent") {
        metrics.increment("email_inbound_reconcile_failed_total", { reason: processed.reason });
        result.failed++;
      } else {
        tally(result, await settle(claim, processed.kind, now));
      }
    } catch (error) {
      // Persistence (or anything unexpected) failed: nothing was acknowledged to anyone, so the row stays pending and is retried.
      log.error(
        { err: error instanceof Error ? error.name : "unknown" },
        "inbound reconcile failed",
      );
      metrics.increment("email_inbound_reconcile_error_total");
      tally(result, await settle(claim, "error", now));
    }
  }
  return result;
}

function tally(result: ReconcileResult, end: "pending" | "failed" | "reconciled") {
  if (end === "pending") result.retrying++;
  else if (end === "failed") result.failed++;
  else result.reconciled++;
}

/**
 * `retryOrExpire` that never throws: if even recording the retry fails (the database is unavailable), the row simply stays PENDING
 * with its lease, which expires and frees it for the next pass, and the other pointers of this pass and the rest of the maintenance
 * pass are not aborted.
 */
async function settle(
  claim: Parameters<typeof retryOrExpire>[0],
  cause: string,
  now: Date,
): Promise<"pending" | "failed" | "reconciled"> {
  try {
    return await retryOrExpire(claim, cause, now);
  } catch (error) {
    log.error(
      { err: error instanceof Error ? error.name : "unknown" },
      "inbound retry bookkeeping failed",
    );
    metrics.increment("email_inbound_reconcile_error_total");
    return "pending";
  }
}

/** Defers the row with backoff, or ends it (expired, or found consumed). */
async function retryOrExpire(
  claim: { id: string; replayKey: string; createdAt: Date; attempts: number },
  cause: string,
  now: Date,
): Promise<"pending" | "failed" | "reconciled"> {
  if (
    now.getTime() - claim.createdAt.getTime() >= INBOUND_RECONCILE.maxAgeMs &&
    claim.attempts >= INBOUND_RECONCILE.minAttemptsBeforeExpiry
  ) {
    // Never report as lost what the ledger says was consumed (an error after the ledger write lands here).
    if (await emailInboundRepository.hasWebhookEvent(claim.replayKey)) {
      await emailInboundPendingRepository.resolve(claim.id, "RECONCILED", "already_consumed", now);
      metrics.increment("email_inbound_reconciled_total", { outcome: "already_consumed" });
      return "reconciled";
    }
    await emailInboundPendingRepository.resolve(claim.id, "FAILED", "expired", now);
    metrics.increment("email_inbound_reconcile_failed_total", { reason: "expired" });
    log.error({ cause }, "quarantined inbound notification expired unprocessed");
    return "failed";
  }
  const delay = Math.min(
    INBOUND_RECONCILE.backoffBaseMs * 2 ** Math.max(0, claim.attempts - 1),
    INBOUND_RECONCILE.backoffCapMs,
  );
  await emailInboundPendingRepository.defer(claim.id, new Date(now.getTime() + delay));
  metrics.increment("email_inbound_reconcile_retry_total", { cause });
  return "pending";
}

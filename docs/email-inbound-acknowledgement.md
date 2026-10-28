# Inbound webhook acknowledgement and recovery

Scope: authentic (signed) `email.received` notifications. What the platform answers, what it has durably recorded when it answers, and how a
notification that arrived while the inbound gate was closed is recovered. **Nothing here was verified against the real Resend.** Whether
Resend retries a 5xx, for how long, whether it can re-deliver a notification, and how long it keeps a received message are all UNVERIFIED
(documentation claims only); the platform does not depend on them for the closed-gate case, but cannot guarantee anything they would provide.

## 1. The finding that led to this design

Before this change a closed inbound gate answered `200 ignored` and wrote nothing, not even the provider's email id. If real mail arrived
while the gate was closed, the provider (which ordinarily stops retrying after a 2xx) had no reason to send it again and the platform had no
record that it existed: **mail could be lost**. That is fixed: the gate-closed branch now acknowledges only after a durable pointer exists.

## 2. Outcome model (the order of the checks in `handleInboundWebhook`)

| Outcome                                                 | HTTP                       | Durable state written                                                       | Provider retries (ordinary, unverified) | Recoverable later                                                               |
| ------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------- |
| Provider not configured                                 | 404                        | none                                                                        | no                                      | n/a (no endpoint)                                                               |
| Body over 256 KiB                                       | 413                        | none                                                                        | no                                      | n/a (not a real notification)                                                   |
| Bad signature or stale                                  | 401                        | none (no fetch, no ledger, no pointer)                                      | no                                      | n/a (not authentic)                                                             |
| Authentic, malformed payload                            | 400                        | none                                                                        | no                                      | no: nothing identifies a message                                                |
| Authentic, other event kinds                            | 200 `ignored`              | none                                                                        | no                                      | n/a (not mail)                                                                  |
| Already consumed (ledger)                               | 200 `duplicate`            | none new                                                                    | no                                      | already durable                                                                 |
| **Gate closed, pointer recorded**                       | 200 `quarantined`          | `email_inbound_pending` row (email id, notification key, reason); no ledger | no                                      | yes, by the reconciler once the gate opens, if the provider still serves the id |
| **Gate closed, pointer NOT recorded**                   | 500 (database) / 503 (cap) | none                                                                        | ordinarily yes (unverified)             | only by the provider's retry; never claimed as stored                           |
| Gate open, fetch transient or ambiguous                 | 503                        | none                                                                        | ordinarily yes (unverified)             | by the provider's retry (and nothing else: see section 6)                       |
| Gate open, fetch permanent (422, over quota, malformed) | 200 `ignored`              | ledger `IGNORED:fetch_*`                                                    | no                                      | no (proven unrecoverable)                                                       |
| Gate open, ingested                                     | 200 `processed` / `held`   | message or held row, then ledger (last)                                     | no                                      | already durable                                                                 |
| Gate open, ignored by policy                            | 200 `ignored`              | ledger `IGNORED:<code>` (unknown recipient, loop, automated, limits)        | no                                      | no (policy; counted in `email_inbound_total` and `email_dropped_last_hour`)     |
| Gate open, persistence failure                          | 500                        | none, or the message without its ledger entry                               | ordinarily yes (unverified)             | the retry finds the stored message and records the ledger (duplicate-safe)      |

A provider retry of a notification whose pointer already ended is answered truthfully (a reconciled one: `duplicate`; a failed one: `ignored`), never `quarantined`. The 5000-row cap is counted and inserted under one advisory lock, so it is exact under concurrent requests. A failure while recording a retry never aborts the pass: the row keeps its lease and frees itself.

A 2xx for `email.received` therefore always means: consumed (ledger), intentionally ignored (ledger, coded), or quarantined (pointer). The
only 2xx without a durable record is a non-mail event kind.

Known remaining drops, unchanged and deliberate: an inbound message dropped by a volume limit or a full review queue is acknowledged and
recorded as `IGNORED` (`rate_limited_*`, `held_limit*`). Messages recovered by the reconciler are NOT subject to this: a limit defers them
(section 4).

## 3. Strategy comparison

| Criterion                        | A. 5xx while closed                                          | B/C. Durable pointer (chosen)                                                    |
| -------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Loss risk                        | depends entirely on the provider's retry window (unverified) | none for the notification; the provider must still serve the message             |
| Retry storm                      | yes: every retry of every message, indefinitely if closed    | none: 200 after the pointer is stored; 503 only at the cap (5000 open rows)      |
| Duplicates and concurrency       | ledger only                                                  | unique notification key; ingestion dedupes per organization; leases              |
| Tenant isolation                 | n/a                                                          | the row holds no tenant: routing happens only after the fetch, by trusted config |
| Payload and secret exposure      | none                                                         | the opaque id only (no address, subject, body, key, signature, header)           |
| Crash between ack and processing | the provider's retry                                         | the pointer survives; the reconciler resumes it                                  |
| Recovery after the gate opens    | only if the provider still retries                           | automatic, bounded, observable                                                   |
| Needs a migration                | no                                                           | yes: one additive table (`20261028000000_email_inbound_pending`)                 |

Also rejected: persisting the fetched message while closed (that IS processing, and needs the fetch the gate forbids), and persisting the raw
webhook body (more data than needed; the notification is only a pointer anyway).

## 4. Reconciliation

`reconcilePendingInbound` (`src/server/email/inbound-reconcile.ts`) runs in the worker's maintenance pass (every minute). It does nothing
while the gate is closed (`assessInboundAcceptance`, the same check the webhook uses). Otherwise it leases up to 20 due pointers and sends
each through the SAME `processInbound` a live notification takes: fetch over the authenticated API, route by trusted configuration, ingest
(held for review like all inbound mail), ledger written last, pointer closed in the same step. Results:

- stored, held, duplicate, ignored by policy: pointer `RECONCILED` (reason = outcome code);
- permanent fetch failure (422, over quota, malformed): pointer `FAILED` with the coded reason, ledger `IGNORED:fetch_*`;
- transient or ambiguous fetch failure, an unexpected error, or a message dropped only by a volume limit: stays `PENDING`, retried with
  backoff (1 minute doubling to 1 hour); a volume limit never consumes a recovered message;
- still unprocessable when it is older than 14 days AND has been attempted at least 24 times (about a day of retrying at the backoff cap): `FAILED` `expired` (critical alert). The age alone is never enough: time spent while the gate was closed does not count, so the first failures after opening are retried. A pointer whose notification the ledger shows consumed is closed as `already_consumed`, never reported as lost.

Idempotency: the notification key is unique; the ledger is unique per key; ingestion dedupes by provider message id per organization; claims
are conditional updates (leases), so any number of workers is safe. A crash after the message is stored and before the ledger entry makes the
next attempt find the stored message and finish. Open pointers are never deleted by retention; resolved ones are purged after 30 days.

## 5. Metrics and alerts

| Signal                                                                                        | Meaning                                                                             |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `email_inbound_refused_total{reason}`                                                         | authentic notifications refused by the gate                                         |
| `email_inbound_quarantined_total{reason,result=created/exists}`                               | pointers recorded (exists = a provider retry of one already recorded)               |
| `email_inbound_quarantine_full_total`                                                         | cap reached: NOT acknowledged (503)                                                 |
| gauge `email_inbound_pending`, `email_inbound_pending_oldest_age_seconds`                     | open pointers and their age (alerts: warn at 1 h and at 100 rows, critical at 24 h) |
| `email_inbound_reconciled_total{outcome}`                                                     | recovered (processed, held, duplicate, ignored, already_consumed)                   |
| `email_inbound_reconcile_retry_total{cause}`                                                  | still pending (unavailable, deferred, error)                                        |
| `email_inbound_reconcile_failed_total{reason}`; gauge `email_inbound_pending_failed_last_day` | unrecoverable (critical alert `email_inbound_reconcile_failed`)                     |
| `email_inbound_reconcile_error_total`                                                         | persistence or unexpected failures during reconciliation                            |
| `email_fetch_unavailable_total`, `email_fetch_permanent_total{reason}`                        | live-path retryable and permanent fetch failures                                    |

Labels are codes only; logs carry codes, never an id of a message, an address, a body, a key or a header.

## 6. Runbook

1. **Detect a closed-gate delivery incident.** `email_inbound_refused_total` rising, `/api/health/email` `inbound: "unverified"`, alert
   `email_inbound_pending_waiting`.
2. **Were messages durably recorded?** Count open pointers (`email_inbound_pending` gauge, or `SELECT count(*) FROM email_inbound_pending
WHERE status = 'PENDING'`). Compare with `email_inbound_quarantined_total{result=created}`. A `quarantine_full` or a 5xx answer means the
   notification was NOT recorded and only the provider's retry (unverified) can bring it back. Anything acknowledged before this change was
   deployed was NOT recorded (the old behavior) and cannot be recovered from the platform.
3. **Enable the gate** only with the recorded sandbox evidence and the explicit approval in
   [email-inbound-sandbox-verification.md](email-inbound-sandbox-verification.md) section 5. Do not open it to flush a backlog.
4. **Reconcile.** Nothing to run: the worker's next maintenance passes drain the pointers (20 per minute). Watch
   `email_inbound_reconciled_total` and the pending gauge fall; `FAILED` rows list their reason in the `reason` column.
5. **Acknowledged but never recorded** (before this change, or a 5xx the provider did not retry): the platform has no record. Only a
   provider-supported listing or replay could recover it, and none is verified. Do not assume the Resend dashboard offers one; check in the
   sandbox, record the result in the evidence file, and only then document a procedure.
6. **Disable processing without a retry storm.** Prefer closing the gate (code revert of `inboundReadiness`, or unset `EMAIL_PROVIDER`): the
   endpoint keeps answering 200 `quarantined`, so the provider does not retry and the pointers wait. Pausing or removing the provider's
   webhook stops delivery altogether; what the provider then does with received mail is unverified. Never answer 5xx deliberately to shed load.
7. **Pointers that cannot be recovered** (`FAILED`): documented as lost for `fetch_over_quota`; for other reasons compare with the evidence
   record. They are alerted for a day and purged after 30.

## 7. Limitations

- The pointer holds an opaque id: if the provider no longer serves the message (retention, quota, deletion) the mail is lost, and this is
  reported (`FAILED`, critical alert), not hidden.
- Quarantine is global, not per tenant (the tenant is unknown before the fetch), capped at 5000 open rows.
- The reconciler processes in arrival order, 20 per minute, per the batch constant.
- Live-path 5xx recovery depends on the provider's retry, which is unverified.

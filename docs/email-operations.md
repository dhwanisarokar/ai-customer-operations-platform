# Email and domain events: operations

Observability, limits, alert thresholds and scheduled housekeeping for the inbound email channel and the durable
domain events. Companion to [email](email.md), the [audit](email-audit-9.2.md) and ADR
[016](decisions/016-durable-domain-events.md). Nothing here was exercised against a real provider.

## Sender authentication contract (summary)

Full text and rationale: `src/server/email/sender-auth.ts` (the schema is the contract; a violation makes the whole
message "malformed" and it is ignored, never guessed at).

| Field          | Shape                                     | Rule                                                                                                                                                                                        |
| -------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spf`          | `{result, domain}`                        | exactly one. `pass` needs the domain it passed for (MAIL FROM or HELO). `none` must have no domain. softfail, permerror, temperror are reported as `fail`                                   |
| `dkim`         | list of `{result, domain}` (0-10)         | one per evaluated signature; `pass` needs the signature's `d=` domain                                                                                                                       |
| alignment      | decided by the platform                   | authenticated domain equals the From domain, or is a parent of it (two or more labels, dot boundary). The reverse is NOT aligned (stricter than relaxed DMARC; needs no public-suffix list) |
| authenticated  | SPF aligned pass OR any DKIM aligned pass | an adapter-reported "pass" for another domain is stored as `fail`                                                                                                                           |
| unknown fields | rejected                                  | no `dmarc` field exists on purpose                                                                                                                                                          |

Stored: `spf` / `dkim` (the platform-evaluated verdict) and `authDetail` (the authenticated domains and per-signature
alignment), so a held message shows WHY it was held. Tests: `src/server/email/sender-auth.test.ts` with
15 scenarios in `tests/helpers/email-auth.ts` (forwarding, ESP bounce domains, a spoofer authenticating its own
domain, an extra foreign DKIM signature, look-alike domains, subdomains, case). The scenarios come from SPF/DKIM/DMARC
semantics; they are **not captured from any provider** and say nothing about how a provider reports its results.
Before a real adapter: confirm how that provider exposes the SPF/DKIM domains and write the mapping test against its documented payload.

## Metrics

Structured log lines, one per event, shape `{module:"metrics", metric, kind:"counter"|"gauge", value, ...labels}`, plus an
in-process registry. Labels are restricted to short codes and UUIDs (anything else becomes `other`), so an address, subject,
body or secret can never reach a log line through a metric (`src/server/observability/metrics.ts`).

| Metric                                                        | Labels                                                                                                                                                                 | Meaning                                                                                                                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `email_webhook_rejected_total`                                | `reason`: bad_signature, stale, malformed, too_large, not_configured                                                                                                   | rejected before any state was touched                                                                                                                                                 |
| `email_delivery_receipt_total`                                | `result`: applied, applied_no_change, duplicate, unmatched, quarantined_ambiguous, quarantined_mismatch, quarantined_invalid, quarantined_send_missing; `type`         | a verified delivery receipt was processed (`unmatched` is retried by the provider)                                                                                                    |
| `email_suppression_total`                                     | `action`: created, blocked_reply, blocked_send, lifted                                                                                                                 | an address was suppressed by a receipt, a reply or a queued send was stopped because of it, or an administrator lifted an entry                                                       |
| `email_inbound_automated_total`                               | `kind`: automated, suspected_bounce; `reason`: auto_submitted, precedence, mailing_list, null_return_path, report, adapter_flag, delivery_status_report, system_sender | automated mail or a suspected failure notice was dropped before routing (no organization label: it is decided before routing)                                                         |
| `email_held_review_total`                                     | `action`: classify, reject, convert; `outcome`: applied, repeated, refused (a 4xx), error                                                                              | a staff review action on held mail (counts only)                                                                                                                                      |
| `email_fetch_permanent_total`                                 | `reason`: malformed, too_large, unroutable, rejected, over_quota                                                                                                       | an authentic inbound notification whose message can never be ingested was acknowledged and recorded as ignored                                                                        |
| `email_inbound_refused_total`                                 | `reason`: inbound_not_verified, fake_in_production                                                                                                                     | an authentic `email.received` refused by the production inbound gate (nothing fetched; a pointer is quarantined, see email-inbound-acknowledgement.md)                                |
| `email_fetch_failure_total`                                   | `kind`: credential, not_found, rate_limited, server, redirect, transport, over_quota, rejected, other                                                                  | every failed fetch of a received message, by coarse kind (never provider text)                                                                                                        |
| `email_webhook_replayed_total`                                | `kind`: inbound, delivery                                                                                                                                              | an authentic notification already consumed (the replay ledger answered `duplicate`)                                                                                                   |
| `email_sender_auth_evidence_total`                            | `evidence`: domains, provider_verdicts_only, none                                                                                                                      | the class of sender evidence of every fetched message (provider verdicts without domains are insufficient evidence, not a failure)                                                    |
| `email_fetch_unavailable_total`                               |                                                                                                                                                                        | a verified notification whose message could not be fetched (provider will retry)                                                                                                      |
| `email_inbound_total`                                         | `outcome`, `reason`, `organizationId`                                                                                                                                  | processed / held (reason) / ignored (reason) / duplicate                                                                                                                              |
| `email_quota_exhausted_total`                                 | `scope`: organization, sender; `organizationId`                                                                                                                        | a volume bound dropped mail                                                                                                                                                           |
| `email_held_queue_saturated_total`                            | `scope`: queue, reason; `reason`, `organizationId`                                                                                                                     | held mail dropped because its queue is full                                                                                                                                           |
| `domain_event_outbox_total`                                   | `result`: recorded, published, failed, redelivered; `type`                                                                                                             | durable event lifecycle                                                                                                                                                               |
| gauges (maintenance, from the database, same on every worker) |                                                                                                                                                                        | `email_held_open{organizationId,reason}`, `email_dropped_last_hour{reason}`, `email_webhook_events_rows`, `domain_event_outbox_backlog`, `..._oldest_age_seconds`, `..._max_attempts` |

Counters are per instance; cross-instance totals come from the log pipeline (metric filters, log-based metrics). The gauges are
read from PostgreSQL, so they are identical from every worker and are the right basis for alerts. `organizationId` is a UUID
label: acceptable cardinality for tens or hundreds of tenants; aggregate it away if the tenant count grows into the thousands.

## Limits

Enforced exactly (per-organization lock, see the audit). Defaults in `INBOUND_LIMITS`:

| Limit                                                                                                 | Default            | Rationale                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| inbound emails per organization per hour                                                              | 500                | far above a real support inbox; a flood hits this before it hurts others                                                                      |
| per sender per hour                                                                                   | 20                 | one human or one ESP; a sender above this is a loop or abuse                                                                                  |
| open held mail per organization                                                                       | 200                | review is manual; more is unreviewable                                                                                                        |
| open held per reason: unauthenticated / archived customer / ambiguous thread / thread-sender mismatch | 100 / 50 / 25 / 25 | **a flood of the cheapest kind (spoofed mail) can no longer fill the queue legitimate held mail needs**; the sum stays within the overall cap |
| organizations per email                                                                               | 5                  | bounds fan-out                                                                                                                                |
| webhook body                                                                                          | 256 KiB            | it is a pointer, not the message                                                                                                              |

A message beyond a bound is acknowledged (HTTP 200) and dropped with a coded ledger entry: `rate_limited_organization`,
`rate_limited_sender`, `held_limit` (queue full), `held_limit_reason` (this kind is full). This is the documented policy.
It is lossy by design; the alerts below exist so a human sees it.

## Alert thresholds (proposals; tune with real traffic)

Evaluated by `evaluateAlerts` from the gauges on every maintenance pass and written as `warn`/`error` log lines
(`alert`, `value`, `threshold`: codes and numbers only). Wire the log pipeline to page on `error` and notify on `warn`.

| Alert                                      | Warn           | Critical                                            |
| ------------------------------------------ | -------------- | --------------------------------------------------- |
| domain events unpublished (oldest age)     | 5 min          | 30 min (realtime and automations are not firing)    |
| outbox backlog                             | 100 events     |                                                     |
| an event retried                           | 8 attempts     |                                                     |
| held queue of one kind                     | 80% of its cap | at the cap (new mail of that kind is being dropped) |
| quota exhausted in the last hour           | any            | 25 drops in an hour (an attack or a loop)           |
| mail dropped because a held queue was full |                | any                                                 |

Log-pipeline rules worth adding (counters, per instance, so use rates over several minutes): `bad_signature` or `stale` above
about 20 in 5 minutes (probing, or a rotated secret nobody updated); `bad_signature` with zero `processed` for 15 minutes (the
integration is down); `email_fetch_unavailable_total` above 5 in 10 minutes (provider API trouble).

## Outbound email operations (Phase 9.3A)

Metrics `email_outbound_total{result}` (sent, retry_scheduled, failed{reason}, unknown, ambiguous, recovered, skipped{reason}, stale,
finalize_failed, wakeup_failed) and gauges `email_outbound_due`, `email_outbound_oldest_due_age_seconds`, `email_outbound_unknown`.
Alerts: **due-but-unsent** email (a retry whose time came, a send nobody picked up, or an attempt whose worker died) at 10 min warn / 60 min
critical; **UNKNOWN** sends warn (an operator must decide; not a health failure). Work waiting by design (a scheduled retry) is not an alert. NEW in 9.4: **50 or more sends due at once** warns (the worker is not keeping up even if none is old yet); the thresholds 10 min / 60 min are unchanged. The "oldest due" age now takes the oldest of each kind (see [email-outbound](email-outbound.md#operational-safety-phase-94)). Gauges added: `email_outbound_processing`, `email_outbound_retry_waiting`, `email_outbound_expired_leases` (informational, never alerted).
Suggested log-pipeline rules: `finalize_failed` above 0 (database trouble while recording outcomes; recovery handles it, but investigate),
`stale` above 0 repeatedly (leases too short for the provider's latency), `wakeup_failed` bursts (Redis trouble; the reconciler covers it),
`failed{reason=permanent}` spikes (a bad sender configuration or a provider issue). Full behavior: [email-outbound](email-outbound.md).

## Worker health

`GET /api/health/background` (200 ok / 503 degraded; coarse states and ages only, no tenant data). It is separate from
`/api/health` on purpose: `/api/health` is the web tier's own check and may be wired to an orchestrator, and a stopped worker
must page someone, not remove web instances from rotation. Point an **external uptime monitor** at it (every minute, alert
after 2-3 consecutive failures); a dead worker cannot report itself, so the monitor must live outside it.

| Check      | Values                                    | Meaning                                                                                                                                                                                                                                   |
| ---------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker`   | `ok` / `stale` / `never` / `not_required` | last successful maintenance pass within 3 minutes / older / no pass ever recorded / no worker expected (plain development: in-process queue, not production)                                                                              |
| `events`   | `ok` / `delayed` / `stuck`                | oldest unpublished domain event under 5 min / over 5 min / over 30 min; computed from the events themselves, so it fires even if no worker ever ran                                                                                       |
| `outbound` | `ok` / `delayed` / `stuck`                | outbound email that is DUE but unsent: under 10 min / over 10 min / over 60 min; also computed from the database, so it fires with a dead worker. `details.unknownEmails`, `dueEmails` and `expiredEmailLeases` are informational numbers |

A worker is _required_ when `NODE_ENV=production` or the BullMQ driver is configured. The heartbeat is one row in
`worker_heartbeats` (additive migration); no new infrastructure. Deployment assumption: **at least one worker process
(`npm run worker`) runs in production**; with none, queued automations, customer AI replies, event retries and retention all
stop, and this check turns red. Graceful shutdown waits (up to 10 s) for an in-flight pass; a pass killed mid-way leaves
only short leases that the next worker takes over.

## Explicit behavior when limits are reached

| Situation                                                                                 | Behavior                                                                                                                             | Visible as                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| organization hourly quota (500) reached                                                   | further mail is acknowledged (200) and **dropped**; spoofed (unauthenticated) mail never counts toward it                            | ledger reason `rate_limited_organization`, metric `email_quota_exhausted_total{scope=organization}`, alert (warn at 1, critical at 25 per hour) |
| one sender over 20/hour                                                                   | dropped, acknowledged                                                                                                                | `rate_limited_sender`                                                                                                                           |
| held queue of one kind full (unauthenticated 100, archived 50, ambiguous 25, mismatch 25) | that kind is dropped; other kinds still have room                                                                                    | `held_limit_reason`, `email_held_queue_saturated_total{scope=reason}`, critical alert                                                           |
| whole held queue full (200)                                                               | dropped                                                                                                                              | `held_limit`, `scope=queue`, critical alert                                                                                                     |
| held mail older than 30 days, unresolved                                                  | **discarded** by the hourly purge (floor 14 days and never below the replay span, because deleting a held row forgets its dedup key) | `email_held_expired_total`, log line with the count                                                                                             |
| replay-ledger entry                                                                       | kept 30 days by default, never fewer than 7, never fewer than twice the provider's replay span                                       |                                                                                                                                                 |
| published outbox row                                                                      | deleted after 7 days; unpublished rows are never deleted                                                                             |                                                                                                                                                 |

Dropping is lossy by design and acknowledged to the provider (a retry would not help). The alerts are what make it
non-silent. Held mail used to be write-only; since Phase G staff can list, classify, reject or explicitly convert it (see "Held-mail review workflow"). Unresolved mail is still purged after 30 days, which is why the queue must be worked and why enabling email for real customers is a prerequisite-gated step (see the readiness report).

## Held-mail review workflow (Phase G)

Held inbound mail (`email_held_messages`) can now be reviewed by staff. **Nothing is ever created or linked automatically**: receiving, listing, viewing and classifying a message change no customer, conversation or message. Only an explicit `convert` request by a person does. Every Resend message is held today (see [email-provider-readiness.md](email-provider-readiness.md)), so this is the only path by which Resend mail reaches the inbox.

**Permissions.** Every route needs `manage_email` (ADMIN and OWNER; MEMBER gets 403, signed out 401) and works on the CALLER'S organization only (derived from the session; an organization id, staff id, status or customer id the server did not ask for is rejected by the strict schemas). Converting also needs the permission of what it changes: `new_customer` needs `create_customers` and `create_conversations`, `existing_customer` needs `create_conversations`, `existing_conversation` needs `update_conversations`. Another organization's message, customer or conversation is "not found", with the same status and message as a missing one.

**Routes** (all JSON, plain text only; the message's HTML is never stored or served):

- `GET /api/email-held`: paginated list (`page`, `pageSize`), oldest first; filters `status`, `classification`, `reason` (comma separated). No bodies.
- `GET /api/email-held/{id}`: one message: sender, recipients, subject, time, text body (`bodyFormat: "text"`), attachment metadata, sender-auth verdicts, review history.
- `POST /api/email-held/{id}/classify`: `{ classification: LEGITIMATE | SPAM | OTHER, note? }`.
- `POST /api/email-held/{id}/reject`: `{ classification?: SPAM | OTHER, note? }` (terminal).
- `POST /api/email-held/{id}/convert`: `{ mode: "new_customer", firstName? }`, `{ mode: "existing_customer", customerId }` or `{ mode: "existing_conversation", conversationId }`, plus `note?`.

**Lifecycle** (`status`; the database also enforces its shape with CHECK constraints):

```
AWAITING_REVIEW --classify--> REVIEWED --classify--> REVIEWED
AWAITING_REVIEW | REVIEWED --reject--> REJECTED     (terminal, resolvedAt set)
AWAITING_REVIEW | REVIEWED --convert--> CONVERTED   (terminal, resolvedAt set, never for SPAM)
```

Anything else (classifying or converting a closed message, converting spam) is a 409. The same request repeated is a safe no-op (same answer, nothing written twice, one audit row).

**Converting.** One transaction takes the organization's inbound lock (the one inbound ingestion takes) and the message's row lock, checks every referenced record in the caller's organization, creates or links the records through the same services inbound mail uses (customer, `CUSTOMER_CREATED` activity, conversation on the EMAIL channel in HUMAN mode, the customer's message, the `email_messages` row that keeps the original `providerMessageId`), and only then marks the message CONVERTED with the ids of what it produced, plus the audit row. Any failure rolls everything back: the message stays as it was and the request can be retried. Rules: `new_customer` never merges (409 if the sender's address already belongs to a customer: link to that customer on purpose with `existing_customer`); an ARCHIVED customer, or a conversation of one, is never written to (409); `existing_conversation` accepts only EMAIL conversations. The sender's address is never used to pick an existing customer. Events (realtime, automations) are announced after the commit, best effort, from the durable outbox. A converted message is a known provider id, so the same email arriving again is a duplicate.

**Concurrency and idempotency.** Review actions on one message are serialized by its row lock; conversions are also serialized per organization with inbound ingestion. Eight concurrent identical conversions create one customer, one conversation, one message and one audit row (tests). Conflicting concurrent conversions: one wins, the others get 409 (or, if identical, the same result).

**Audit** (`email_held_audits`, append-only, inserted in the transaction of the change): organization, held message id, the authenticated staff member (from the session, never the request), action (`classify` / `reject` / `convert`), from and to status, classification, mode, the customer, conversation and message ids, the optional note (at most 500 characters), time. No message content. Failed or refused requests write nothing. The audit row has no foreign key to the held message, so it outlives the message's expiry.

**Retention.** Unchanged: UNRESOLVED (AWAITING_REVIEW or REVIEWED) held mail older than 30 days is discarded by the hourly purge; resolved mail is kept. Dropping resolved bodies after 90 days is still NOT implemented (a converted message duplicates its text in `messages`).

**What review does not do:** it never touches delivery receipts, outbound sends or suppressions; it downloads and stores no attachment (metadata only) and requests no URL in a message; it does not make Resend inbound production-ready. **Real Resend inbound behavior remains unverified** (docs/email-provider-readiness.md); this workflow is tested only with held mail produced by the platform's own ingestion path. Owners and admins can use **Inbox > Held email** or the review API.

## Inbound monitoring, alert response, disable and rollback (Phase H)

How an operator tells the inbound situations apart (signature failures, retryable and permanent fetch failures, unroutable mail, held mail waiting, duplicates, sender evidence unavailable, review failures), the proposed alerts, the rollback and disable procedure and the production activation criteria are in [email-inbound-sandbox-verification.md](email-inbound-sandbox-verification.md) (sections 5, 7 and 8). What happens to a notification that arrives while the inbound gate is closed (quarantine, reconciliation, what cannot be recovered) and the runbook for it are in [email-inbound-acknowledgement.md](email-inbound-acknowledgement.md). In short: `email_webhook_rejected_total{reason}` for signatures, `email_fetch_failure_total{kind}` and `email_fetch_unavailable_total` for retryable fetches (a sustained `credential` kind means the key), `email_fetch_permanent_total{reason}` for permanent ones, `email_webhook_replayed_total` and `email_inbound_total{outcome=duplicate}` for duplicates, `email_held_open` for the queue, `email_sender_auth_evidence_total` for evidence, `email_held_review_total{outcome}` for review failures, `email_inbound_refused_total` for the production gate. **Inbound is not production-verified; the gate is closed.**

## Scheduled housekeeping

Work that must repeat: re-publish unpublished domain events (every minute), expire replay-ledger entries and published
outbox rows (hourly), compute gauges (every minute). Options evaluated:

| Option                                                            | Cost                                                                                                                                                                         | Verdict                                       |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **A timer inside the existing worker process** (`npm run worker`) | none: the worker already runs in production (automations, customer AI) and needs only PostgreSQL for this                                                                    | **chosen**                                    |
| BullMQ repeatable jobs                                            | a new job kind on the shared queue, Redis becomes the source of the schedule (a flushed Redis loses it until restart), and the in-memory development queue has no equivalent | rejected                                      |
| External cron calling an authenticated endpoint                   | a new secret and endpoint to secure                                                                                                                                          | only if a deployment has no worker; not built |
| `pg_cron`                                                         | database extension, not portable                                                                                                                                             | not needed                                    |

It is safe with any number of workers: outbox rows are claimed with conditional updates, deletes are idempotent, gauges are
read-only, and a slow pass never overlaps the next one in the same process. A deployment without the worker (the in-process
development queue) does not run it; nothing is lost, the work waits in the database. This is the same loop the outbound stage
(retries, delivery state recovery) and held-mail expiry use: **no scheduler was added for email alone.**

### Retention and provider retry horizons

Rule: a dedup key must live longer than anything that could replay it, namely the adapter's freshness window and the provider's retry horizon.

| Data                                                 | Retention                                                                                             | Floor / reason                                                                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| replay ledger                                        | 30 days                                                                                               | refuses fewer than 7 days; Mailgun documents retries for about 8 hours; **SES/SNS horizon is not verified**, confirm before the adapter    |
| published outbox rows                                | 7 days                                                                                                | audit trail only                                                                                                                           |
| unpublished outbox rows                              | never purged                                                                                          | an alert fires instead                                                                                                                     |
| held mail, unresolved (implemented)                  | 30 days, then discarded by the hourly purge (`email_held_expired_total` and a log line; no audit row) | must stay above the provider retry horizon, because deleting a held row forgets its `providerMessageId` (a late retry would be held again) |
| held mail, resolved (CONVERTED or REJECTED, Phase G) | kept; dropping the body after 90 days is NOT implemented yet                                          |                                                                                                                                            |
| `email_messages`                                     | with the conversation                                                                                 | the permanent dedup record                                                                                                                 |

Held-mail expiry runs in the hourly purge step (unresolved mail only: AWAITING_REVIEW and REVIEWED). Resolved mail is kept; a later change may drop its body after 90 days.

## What distinguishes the outbound situations (Phase 9.4)

| Situation                                               | What you see                                                                                                               | Alert                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Healthy queue, retries waiting for their scheduled time | `retryWaiting` > 0, `due` = 0; not in the attention view                                                                   | none                                                                  |
| Normal in-flight work                                   | `processing` > 0 with a valid lease; not listed                                                                            | none                                                                  |
| Worker stopped or cannot reach the provider             | `due` > 0 and its age grows; sends appear as `queued_overdue` / `retry_overdue` after 10 minutes; the heartbeat goes stale | delayed at 10 min, stuck at 60 min; `/api/health/background` degraded |
| A worker died holding a send                            | `expiredLeases` > 0; listed as `lease_expired` after 2 more minutes; recovered automatically once any worker runs          | same age alerts                                                       |
| Backlog the worker cannot keep up with                  | `due` >= 50                                                                                                                | `email_outbound_backlog` (warn)                                       |
| Outcome unknown                                         | `unknown` > 0; listed as `unknown`                                                                                         | `email_outbound_unknown` (warn); not a health failure                 |

`/api/health/background` is unauthenticated and returns only coarse states and counts (no tenant data, no addresses); the organization-scoped
detail lives in the authenticated attention view. A platform-wide authenticated view does not exist (no platform-operator role).

## Outbound abuse limits and provider assessment (Phase 9.6)

| Metric                                                            | Meaning                                                                                                                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `email_outbound_rejected_total{reason}`                           | a reply was refused by a limit: `org_day` (daily quota exhausted: also logged at warn), `org_minute`, `user_minute`, `recipient_hour`                             |
| `email_provider_rejected_total{reason}`                           | the configured provider is refused for SENDING (inconsistent or weak capability declarations, or not verified in production); outbound is unavailable until fixed |
| `email_outbound_total{result="settle_pending"}`                   | an ambiguous attempt whose lookup said "not found" before the settle window: waiting, nothing resent                                                              |
| `email_outbound_total{result="lease_too_short"}`                  | the final lease check failed after the extension (the clock jumped): nothing was sent, a retry was scheduled WITHOUT using retry budget                           |
| `email_outbound_total{result="recovered", reason="await_settle"}` | recovery found the window not yet over; asks again next pass                                                                                                      |

Alert proposals: any `email_provider_rejected_total` in production (page: no customer email is leaving); `org_day` rejections for one organization (a quota
conversation, or abuse); a sustained `org_minute` or `user_minute` rate (a script is sending). Limits are per organization and the same for all of them; to raise one
temporarily set the `EMAIL_OUTBOUND_*` variable (ceilings 600 per minute, 100000 per day, 120 per account per minute, 100 per recipient per hour) and restart.
A refused reply is not queued: the staff member is told to try again shortly (generic message, `Retry-After`).

Re-check outcomes: **inconclusive** means the provider says "no record" but the lookup no longer remembers that far back; the send stays UNKNOWN. The age needed before any
re-check or operator resolution is `max(10 minutes, the claim's lease + the provider's settle window)` (`resolveGuardMs`).

Phase 9.7 additions: `email_outbound_total{result="lease_extended"}` (a claim moved its own lease so the provider's settle window fits; normal under a slow database, a rising rate means the
database or the worker is slow), `{result="lease_extend_refused"}` (the extension was refused: recovery took the send over, or the database failed; no call was made; investigate if sustained),
`{result="recovered", reason="await_settle"}` (recovery found a settle window open and moved the lease to its end). Email wake-up jobs are removed from Redis as soon as they finish, so the queue's
completed/failed sets hold no email jobs; a wake-up that arrives while the same id is running is dropped and re-queued by the next maintenance pass (at most about a minute of delay).

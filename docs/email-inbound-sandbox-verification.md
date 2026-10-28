# Resend inbound: sandbox verification plan and production activation gate (Phase H)

**Status: the sandbox verification has NOT been performed.** Nothing in this repository has been observed against the real Resend. Every
automated test uses a mocked API and fails on any network attempt; they prove how the PLATFORM behaves, not how Resend behaves. The inbound
activation gate is CLOSED: `RESEND_INBOUND_READINESS` is `declared` with no evidence, and production refuses received mail for it
(`assessInbound`, see below). This document is the plan for the separate, explicitly authorized activity that can change that.

Sending and receiving are separate claims. `ProviderReadiness` (outbound) and `inboundReadiness` (inbound) are separate declarations
with separate gates: a verified outbound path opens nothing for inbound, and the reverse.

## 1. The gate today (what stops production, and what each condition is)

| Gate                                                               | Where                                                       | Effect in production with the shipped Resend adapter                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider configuration (key shape, signing secret, domain)         | `config.ts`, startup (web and worker), `email:check-config` | Refuses an incomplete or malformed configuration. Says nothing about verification.                                                                                                                                                                                                                                                                                                                                                            |
| Outbound readiness `declared` -> `verified` with evidence          | `assessProvider`, `getSendingProvider`                      | Sending unavailable (`not_verified_for_production`). Nothing is queued or sent.                                                                                                                                                                                                                                                                                                                                                               |
| **Inbound readiness `declared` -> `verified` with evidence** (new) | `assessInbound`, `assessInboundAcceptance`                  | An authentic `email.received` is not fetched or ingested: a pointer to it (provider email id only) is durably quarantined and only then acknowledged (200 `quarantined`; 5xx if it could not be recorded), see [email-inbound-acknowledgement.md](email-inbound-acknowledgement.md) (`email_inbound_refused_total{reason=inbound_not_verified}`); an organization cannot be switched on; `/api/health/email` reports `inbound: "unverified"`. |
| Per-organization: address verified AND enabled                     | `settings.ts`                                               | Routing only for enabled, verified support addresses.                                                                                                                                                                                                                                                                                                                                                                                         |
| Every message held for review                                      | `extractSenderAuth`                                         | Even after the gate opens, nothing becomes a customer or conversation without an explicit staff action (Phase G).                                                                                                                                                                                                                                                                                                                             |

**What changed in Phase H, and why.** Before Phase H the capability policy gated SENDING only: `handleInboundWebhook`, `setEmailEnabled` and the
health report used the configured provider directly, so a production deployment with Resend credentials accepted, fetched and held inbound
mail while outbound stayed refused, and nothing recorded that receiving had ever been verified. The new rule closes that: in production
received mail is accepted only for a provider whose `inboundReadiness` is `verified` with a pointer to evidence. Delivery receipts
(`email.delivered`, `email.bounced`, ...) are NOT affected by this gate: they are a different event kind on the same endpoint (with outbound unverified no send exists for
a receipt to be about). Risk of the change, and its follow-up fix: the first version of the gate acknowledged a refused message
without recording anything, so Resend would stop retrying and the platform kept not even the message id: that could LOSE mail if the gate was
closed while real mail arrived. A refused authentic notification is now quarantined as a pointer (provider email id and notification key, no
content, no tenant) BEFORE it is acknowledged, and a reconciler processes the pointers through the normal pipeline once the gate opens
([email-inbound-acknowledgement.md](email-inbound-acknowledgement.md)). What this cannot guarantee: that Resend still serves the message
when the gate opens (its retention of received mail is unverified; a message received over quota is documented as not retrievable). The MX record should still not point at Resend until activation.

## 2. Safety boundaries for the sandbox activity

- A dedicated Resend account or project, a dedicated test domain or subdomain (for example `inbound-test.<your-domain>`), test-only API key and
  webhook signing secret, a test mailbox you control, and a dedicated webhook endpoint (a non-production deployment or a tunnel to a local
  instance). Never the production domain, keys, database or Redis.
- The API key must have FULL access: Resend documents that a send-only key gets 401 `restricted_api_key` on non-sending endpoints, and receiving
  is one of them.
- A disposable PostgreSQL and Redis for the platform instance under test. Do not run migrations against a shared or hosted database.
- No real customer data, no real customer email. Use messages you write for the test, identified by a test run id in the subject.
- Never record keys, signing secrets, full authentication headers or message bodies in evidence. Redact addresses to the test domain.
- Do not point the sandbox webhook at production infrastructure, and do not copy sandbox credentials into `.env.prod`.

## 3. Proposed external actions (present these and get approval BEFORE doing any of them)

Nothing below has been done. Each needs explicit approval, because each changes DNS, provider configuration or sends mail.

| #   | Action                                                                                                                                                          | Possible effect                                                                                                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Create a sandbox Resend account/project and a full-access test API key                                                                                          | A resource in a third-party account; usage counts toward its quota (sent AND received emails both count).                             |
| 2   | Add the test subdomain to Resend and publish its MX (receiving) and SPF/DKIM records at your DNS host                                                           | DNS change: mail for that subdomain is delivered to Resend. Use a subdomain that carries no other mail. Propagation is not instant.   |
| 3   | Register the webhook (`email.received` and the delivery events) at the sandbox endpoint                                                                         | Resend begins POSTing signed events to that URL; failures are retried for about 27 hours.                                             |
| 4   | Run the platform instance (non-production, disposable database and Redis) with `EMAIL_PROVIDER=resend` and the sandbox values in a local, untracked environment | The instance contacts the real Resend API (the fetch of received messages). This is the only outbound request the inbound path makes. |
| 5   | Send test messages from a test mailbox to the sandbox addresses                                                                                                 | Real mail traverses real systems. Messages carry only test content.                                                                   |
| 6   | Teardown (section 9)                                                                                                                                            | Removes the DNS records, webhook and key.                                                                                             |

## 4. Procedure and what to record

For every case record: the test id (`H-<n>`), a timestamp (UTC), the expected behavior (below), the observed behavior, the platform's
response/metric/ledger/held-row evidence, and any deviation. Write it in `docs/email-provider-evidence-resend.md` (the evidence record; it is the
file `inboundReadiness.evidence` would point to). Redact everything sensitive; keep message content to the test marker.

### 4.1 Webhook delivery and request security

| Id  | Case                                                                                                                        | Expected                                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| H-1 | A real `email.received` for a message to a configured address                                                               | 200; one fetch `GET /emails/receiving/{id}?html_format=cid`; one held row (`UNAUTHENTICATED_SENDER`); one ledger entry after the row |
| H-2 | The same request with the signature removed, altered, or for another body (replay a captured request with one byte changed) | 401 (`bad_signature` or 400 `malformed`); no fetch, no ledger entry, no held row                                                     |
| H-3 | A captured genuine request replayed after the 300 s tolerance                                                               | 401 `stale`; nothing else                                                                                                            |
| H-4 | A body larger than 256 KiB, and a request with a lying Content-Length                                                       | 413; nothing else                                                                                                                    |
| H-5 | The same genuine request delivered twice (resend from Resend's dashboard)                                                   | second is 200 `duplicate` (`email_webhook_replayed_total`), no new row                                                               |
| H-6 | Two notifications (two `svix-id`s) for one message                                                                          | one held row (`providerMessageId` is unique); the second is `duplicate`                                                              |

### 4.2 Fetch behavior

| Id   | Case                                                              | Expected                                                                                                                                                             |
| ---- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-7  | Fetch right after the notification                                | 200 with the documented fields. Record whether any field the adapter reads is absent or differently shaped (headers, `received_for`, `authentication`, `message_id`) |
| H-8  | A key without full access (temporarily)                           | 401 `restricted_api_key` -> webhook 503, `email_fetch_failure_total{kind=credential}`; nothing recorded; retried by Resend                                           |
| H-9  | An invalid/deleted key                                            | Resend answers 400 `validation_error` (documented) -> webhook 503 (retried, NOT acknowledged); `kind=other`                                                          |
| H-10 | A message received while the account was over quota               | 403 `email_above_quota` -> 200 `ignored`, ledger `IGNORED:fetch_over_quota`                                                                                          |
| H-11 | Redirects, rate limits (429), 5xx, timeouts                       | cannot be provoked on demand: covered by the mocked tests; note any occurrence seen during the run                                                                   |
| H-12 | Confirm the only outbound request is the documented host and path | network log of the instance shows exactly `api.resend.com/emails/receiving/{id}` and nothing else (no `raw.download_url`, no attachment URL, no URL in a body)       |

### 4.3 Content

| Id   | Case                                                                                | Expected                                                                                                                    |
| ---- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| H-13 | Plain-text message with sender display name, To, Cc                                 | metadata preserved; body text as sent (control characters removed)                                                          |
| H-14 | HTML-only message with a script, a remote image and a link                          | stored as plain text without markup; nothing fetched; review API serves `bodyFormat: "text"`                                |
| H-15 | Message with attachments                                                            | name/type/size stored; NO download request; review shows metadata only                                                      |
| H-16 | Non-ASCII subject and body, very long subject                                       | stored safely (subject <= 500, body bounded); record how Resend encodes them                                                |
| H-17 | An auto-reply, a list message, and a bounce-like failure notice sent to the address | each dropped by classification (`email_inbound_automated_total`), none held; none changes a delivery receipt or suppression |

### 4.4 Routing (the matrix that decides whether `received_for` is trustworthy)

Verify against actual responses; change nothing in the routing logic unless the observed behavior and a clear security model justify it.

| Id   | Case                                                      | Expected (current safe behavior)                                                                                        | Record                                                           |
| ---- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| H-18 | Single support recipient                                  | routed to that organization only                                                                                        | the exact `received_for` value                                   |
| H-19 | Two recipients (both configured, different organizations) | each organization gets its own isolated copy (at most five); or, if `received_for` is empty, ignored `fetch_unroutable` | what `received_for` contains                                     |
| H-20 | BCC delivery                                              | routed only if `received_for` names the address; never from To/Cc/Bcc                                                   | whether `received_for` appears and what it says                  |
| H-21 | Forwarded message (mailbox forwards to the address)       | routing by `received_for` only; the forwarding sender is shown as From                                                  | the headers Resend gives, and whether `Received` is Resend's own |
| H-22 | A configured alias / plus-tag (`help+x@`)                 | plus-addressing is NOT interpreted: unknown recipient unless the exact address is configured                            | the value                                                        |
| H-23 | Message with no usable `received_for`                     | acknowledged and ignored (`fetch_unroutable`); never guessed                                                            | when this happens                                                |
| H-24 | Unknown address on the domain                             | ignored `unknown_recipient`                                                                                             |                                                                  |
| H-25 | Disabled or unverified support address                    | ignored `unknown_recipient`; no row                                                                                     |                                                                  |
| H-26 | A spoofed To header naming another organization's address | no effect on routing                                                                                                    |                                                                  |

Key question to answer from these: is `received_for` derived from Resend's own `Received` header (trustworthy) or can a sender influence it?
If it cannot be established, the limitation stays documented and the safe behavior (ignore or hold) stays.

### 4.5 Sender-authentication evidence

Goal: find out exactly what Resend exposes, without trusting the sender. Record the real shape of `authentication` and of every header.

- Does `authentication` carry anything beyond the three verdict strings (a domain, a selector, `smtp.mailfrom`, `header.d`)? Capture the raw
  keys (not message content) for: a message from a domain with SPF+DKIM+DMARC, a message from a domain with none, a spoofed From from an
  unrelated sender, and a message forwarded by a mailbox provider.
- Is there a header Resend adds itself (not the sender) that names the domains each check ran for? An `Authentication-Results` header is only
  trustworthy if it was added by Resend's receiving MTA and the sender cannot insert a competing one; this must be demonstrated, not assumed.
- Policy that stays in force until a trustworthy domain source is shown: **verdicts are information for the reviewer only** (stored as
  `providerVerdicts` with `evidence: "provider_verdicts_only"`), never an authentication; every message is held. A pass verdict is not DMARC
  alignment, an absent verdict is "insufficient evidence" and not a failure, and the platform keeps deciding alignment itself.
- Only if a trustworthy domain source exists: change `extractSenderAuth` (the single place), add tests with the real shapes (every verdict,
  malformed, missing), and still keep mail held until an explicit policy decision.

### 4.6 Phase G review workflow, end to end (sandbox messages only)

| Id   | Case                                                                                  | Expected                                                                                                       |
| ---- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| H-27 | A held message waits; list, view and classify as a member and as an admin             | member 403; admin sees it; no customer/conversation created by viewing or classifying                          |
| H-28 | Another organization's admin requests it by id                                        | 404, identical to an unknown id                                                                                |
| H-29 | Convert (`new_customer`), repeat the request, and send the same request twice at once | one customer, one conversation, one message; the repeat returns the same records; audit names the session user |
| H-30 | Convert while the customer's address already exists                                   | 409; link on purpose with `existing_customer`                                                                  |
| H-31 | After conversion Resend re-announces the email                                        | `duplicate`; nothing new                                                                                       |
| H-32 | Check delivery receipts, suppressions and outbound sends before and after review      | unchanged                                                                                                      |

## 5. Evidence required to open the inbound gate

All of the following, recorded in `docs/email-provider-evidence-resend.md`, reviewed by a person other than the author:

1. H-1..H-6 passed (signature, tolerance, size, duplicates), with timestamps.
2. H-7 shape confirmed field by field against `resend-inbound.ts` (deviations fixed in code and tests first).
3. H-8..H-12 observed (credential problems retry, only proven permanent failures acknowledged, only the documented host is contacted).
4. The routing matrix (H-18..H-26) observed, and `received_for` shown to be derived by Resend, not by the sender; or the limitation documented and the safe behavior kept.
5. A written sender-authentication policy (section 4.5) and, if domains are available, tests with real shapes.
6. H-27..H-32 passed in the sandbox with the real adapter.
7. Monitoring in place and exercised (section 7), including one alert fired on purpose.
8. The disable and rollback procedure (section 8) executed once.
9. Production provider configuration reviewed: production domain and MX only at activation, production key and signing secret in the host's secret store, webhook pointing at the production endpoint, `npm run email:check-config` clean, `/api/health/email` consistent.
10. An explicit activation decision by the owner (a commit that sets `RESEND_INBOUND_READINESS` to `verified` with the evidence path). Outbound verification, if wanted, is a separate decision with its own evidence.

The gate stays closed until every item exists. Passing automated tests, a clean build or a configuration flag is not evidence.

## 6. Known provider-contract uncertainties (from documentation; NOT observed)

- Whether `received_for` is present for every ordinary message, how it behaves for several recipients, BCC and forwarding, and whether it comes from Resend's own `Received` header.
- The exact shape of repeated headers inside `headers`, and the format of `message_id` (with or without angle brackets; both are accepted).
- Whether `authentication` or any header carries the domains that passed SPF/DKIM (the platform needs them to decide alignment).
- Maximum inbound message and attachment sizes, and how Resend treats spam.
- Whether Resend limits or delays fetching a received email right after the notification (404 is retried).
- The origin and authentication of `raw.download_url` and attachment `download_url` values (never requested by the platform).
- Documented but never observed here: the error table (400 `validation_error` for an invalid key on non-sending endpoints, 401 `restricted_api_key`, 403 `email_above_quota`, 409 `resource_locked`, 422 `invalid_parameter`, 429 `rate_limit_exceeded`, 500, 503) and that received emails count toward the daily and monthly quota.

## 7. Monitoring: how an operator tells the situations apart

| Situation                     | Signal                                                                                                                                                                                                       | Action                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook signature failures    | `email_webhook_rejected_total{reason = bad_signature / stale / malformed / too_large}`; warn log (reason only)                                                                                               | A burst of `bad_signature` after a rotation: wrong `EMAIL_WEBHOOK_SECRET`. Otherwise probing: no action.                                                                                                                                                                                                                              |
| Inbound refused by the gate   | `email_inbound_refused_total{reason}`, `email_inbound_quarantined_total{result}`, gauges `email_inbound_pending` and `email_inbound_pending_oldest_age_seconds`; `/api/health/email` `inbound: "unverified"` | Expected until activation, and each one is a quarantined pointer to reconcile (see [email-inbound-acknowledgement.md](email-inbound-acknowledgement.md)). After activation, any occurrence means the gate was closed again: see section 8. `email_inbound_quarantine_full_total` > 0 means notifications were NOT acknowledged (5xx). |
| Quarantine recovery           | `email_inbound_reconciled_total{outcome}`, `email_inbound_reconcile_retry_total{cause}`, `email_inbound_reconcile_failed_total{reason}`, `email_inbound_reconcile_error_total`                               | `failed` > 0 is lost mail (the provider no longer serves it): alert `email_inbound_reconcile_failed`.                                                                                                                                                                                                                                 |
| Fetch failed, will be retried | `email_fetch_unavailable_total`; `email_fetch_failure_total{kind = credential / not_found / rate_limited / server / redirect / transport / other}`                                                           | `credential` > 0 for more than a few minutes: key rotated, restricted or deleted: fix the key (Resend retries for ~27 h). `not_found` right after a notification is normal; sustained is not.                                                                                                                                         |
| Permanent fetch failure       | `email_fetch_permanent_total{reason = malformed / too_large / unroutable / rejected / over_quota}`; ledger `IGNORED:fetch_*`                                                                                 | `over_quota`: the Resend plan; `unroutable`: check routing (H-23); `malformed`: contract drift, compare with the evidence record.                                                                                                                                                                                                     |
| Duplicate events              | `email_webhook_replayed_total{kind}`, `email_inbound_total{outcome=duplicate}`                                                                                                                               | Normal; a sudden rise means the provider is retrying (look for 5xx from us).                                                                                                                                                                                                                                                          |
| Held messages awaiting review | gauge `email_held_open{organizationId,reason}`; saturation `email_held_queue_saturated_total`                                                                                                                | Work the queue; unresolved mail is purged after 30 days.                                                                                                                                                                                                                                                                              |
| Sender evidence unavailable   | `email_sender_auth_evidence_total{evidence = domains / provider_verdicts_only / none}`                                                                                                                       | `provider_verdicts_only` is the expected state for Resend today. A shift to `none` means the response lost `authentication`.                                                                                                                                                                                                          |
| Review or conversion failures | `email_held_review_total{action, outcome = applied / repeated / refused / error}`                                                                                                                            | `refused` is a 4xx (permission, not found, conflict); `error` is a failure: look at the logged request id.                                                                                                                                                                                                                            |

Alerts are proposals until real traffic exists: page on `credential` fetch failures sustained for 15 minutes, on `error` outcomes of review
actions, and on `email_held_open` approaching its caps; warn on any `email_fetch_permanent_total`.

## 8. Rollback and disable

- Fastest: in the provider dashboard remove or pause the `email.received` webhook (and, if needed, the MX record). The platform then receives nothing.
- In the platform: set `inboundReadiness` back to `declared` (code change, deploy) or unset `EMAIL_PROVIDER`: production refuses received mail at once
  (authentic requests are quarantined as pointers, answered 200 `quarantined`, and nothing is processed until the gate opens again). Existing organizations can still be switched off in settings.
- Held mail already stored stays reviewable (the review API does not depend on the gate). What Resend does with messages received while the webhook is paused (retries for about 27 hours, then?) was NOT verified: check it in the
  sandbox. The platform deduplicates by `resend:<email id>` if anything is delivered again.
- Rehearse this once in the sandbox (evidence item 8).

## 9. Sandbox teardown

Delete the sandbox webhook, remove the test subdomain's MX/SPF/DKIM records, revoke the test API key and signing secret, delete the sandbox
Resend resources, drop the disposable database and Redis keys, and remove the sandbox values from every local environment file. Confirm
`git status` shows no environment file and no key-like literal. Record the teardown in the evidence record.

## 10. Safe troubleshooting

- Never paste keys, signing secrets or `Authorization` headers into tickets or logs. The adapter never logs them; the application logs ids and coarse codes only.
- 401 from the webhook: compare the signing secret (not the API key). 503 from the webhook: read `email_fetch_failure_total{kind}` before anything else.
- A message that never appears: check the ledger (`IGNORED:fetch_*`), the organization's address (enabled and verified), then `received_for` in the evidence capture.
- Use `npm run email:check-config` and `GET /api/health/email`; neither prints a variable value or contacts the provider.

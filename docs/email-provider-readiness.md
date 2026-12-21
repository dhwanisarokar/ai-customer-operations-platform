# Provider readiness: evidence required before a real adapter is enabled (Phase 9.6)

This is the gate between "an adapter exists" and "an adapter may send customers' email". Nothing here is satisfied today: the
only providers are the in-memory **fake**, which models the behaviours but proves nothing about any real provider, and the **Resend adapter** (Phase E), which has only ever run against a mocked API and is `declared`, never `verified` (see "The Resend adapter" below).

## Declared is not verified

`EmailProvider` carries two separate things (`src/server/email/provider.ts`):

- `sending: SendingCapabilities` - what the adapter author **declares**: idempotency and how long keys are remembered, whether a
  lookup by key exists, how consistent it is, how long it remembers, and how long a request we stopped waiting for can still be
  accepted. `null` always means unknown, and unknown is treated as "no guarantee".
- `readiness: ProviderReadiness` - `fake`, `declared` or `verified`. `verified` requires a non-empty `evidence` (a path to the
  filled-in checklist below, committed with the adapter).

`assessProvider` (`src/server/email/provider-policy.ts`) decides whether a provider may **send**, in this environment:

| Rule                                                                                                                     | Where it applies |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| declarations must be internally consistent (see the table below); an inconsistent or too-weak declaration is **refused** | everywhere       |
| `fake` readiness (or the name `fake`) is refused                                                                         | production       |
| anything but `verified` with evidence is refused (`declared` is allowed only while developing)                           | production       |

A refused provider is **never used in a weaker mode**: outbound email is simply unavailable (no reply can be recorded, a send
queued earlier is not delivered and is not lost), the reasons are logged once (codes only) and counted
(`email_provider_rejected_total{reason}`). Inbound handling and address setup are unaffected.

## Configuration contract (Phase D)

`src/server/email/config.ts` is the one place that says which variables a provider needs and what "missing" and "malformed" mean. No provider is selected, so it is provider-neutral and covers only what the `EmailProvider` interface needs; account ids, regions and endpoints are added with the adapter that needs them.

| Variable                 | web                      | worker   | Rule                                                                                                                                   |
| ------------------------ | ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_PROVIDER`         | choose                   | choose   | unset = email off (healthy); `fake` = development and tests only (refused in production); a name this build does not know is malformed |
| `EMAIL_PROVIDER_API_KEY` | required (live provider) | required | printable ASCII, no spaces, 8 to 512 characters                                                                                        |
| `EMAIL_WEBHOOK_SECRET`   | required (live provider) | not used | printable ASCII, no spaces, 24 to 512 characters; verifies inbound and delivery notifications                                          |
| `EMAIL_PLATFORM_DOMAIN`  | required (live provider) | not used | lowercase host name; organizations send from `<name>@<domain>` (so there is no separate sender variable)                               |

- **One decision, one provider list.** `evaluateEmailConfiguration` (= the contract plus what the environment schema says about the `EMAIL_*` variables) is what startup of the web process and of the worker, `GET /api/health/email`, `npm run email:check-config` and `loadEmailProviderConfig` all call, and `src/lib/email-providers.ts` is the single list of provider names that both the schema and the contract read. A test runs 162 combinations of provider, domain, key and secret through all of them and fails if they ever disagree. The provider NAME is matched exactly like the schema does (only unset or empty means off; `" fake "` or `FAKE` is malformed, never corrected).
- **Both processes apply the same rules** at startup (`assertRuntimeConfig` calls the same decision): in production an incomplete or malformed live configuration stops the process with the variable NAMES and kinds (`missing`, `malformed`, `not_allowed`) and never a value. Development and tests never need credentials, and nothing falls back from a live provider to the fake or the other way round.
- **Secrets** are `Secret` objects in the typed `EmailProviderConfig` (`loadEmailProviderConfig`): they print as `[redacted]` in logs, JSON and `util.inspect`, and a test fails if a client component or anything under `components`, `features` or `hooks` references them.
- **Validate without sending anything:** `npm run email:check-config -- --role web|worker [--production]` reads the environment, prints names and kinds only, contacts nothing, exits 1 when misconfigured. `GET /api/health/email` reports the running web process (coarse states). Startup does not depend on provider connectivity.
- **`loadEmailProviderConfig`** is the only intended reader of the credentials and has no caller yet (no adapter exists). It returns `null` for off and for the fake, a typed config with `Secret` values for a ready live provider, and throws names only otherwise. Its shape is deliberately limited to what the interface needs today; the adapter that needs more (an account id, a region) adds a field with its own validation and test.
- **Not covered, by design:** a stopped or differently configured worker is invisible to the web process. The worker refuses to start with an invalid configuration, and a stopped worker shows in `/api/health/background`.

## The Resend adapter (Phase E): built, tested against a MOCK, not activated

`src/server/email/resend-provider.ts` and `resend-webhook.ts`. No request has ever been made to Resend and no email has been sent: the adapter takes an injected `fetch`, every test gives it a mock, and `forbidNetwork` (tests/helpers/resend-mock.ts) fails a test that touches the real network. `readiness` is `declared` with no evidence, so **production refuses to send with it** (`not_verified_for_production`) until a person fills in the checklist below and flips it; in development it may be used so sandboxes work.

**Verified from Resend's and Svix's documentation** (resend.com/docs and docs.svix.com, read for this phase):

- Send: `POST https://api.resend.com/emails`, `Authorization: Bearer re_...`, JSON `from` (`Name <addr>`), `to` (at most 50), `subject`, `text`, `headers`, `tags` (name and value: ASCII letters, digits, `_`, `-`), response `{ "id": "<uuid>" }`.
- Idempotency: header `Idempotency-Key` (1-256 characters, kept **24 hours**). Same key and payload returns the original response and sends nothing again; a different payload is `409 invalid_idempotent_request`; a request still in flight is `409 concurrent_idempotent_requests` (safe to retry later); a bad key is `400 invalid_idempotency_key`.
- Errors (status and `name`): 400/422 `validation_error`, `missing_required_field`...; 401 `missing_api_key` and `validation_error` ("API key is invalid"); 403 `validation_error` (domain not verified, test-mode recipient) and `restricted_api_key`/`suspended_api_key`/`invalid_permission`; 404, 405; 409 as above and `resource_locked`; 429 `rate_limit_exceeded`, `daily_quota_exceeded`, `monthly_quota_exceeded`; 500 `application_error`, 503 `service_unavailable` ("retry later").
- Webhooks are Svix: headers `svix-id`, `svix-timestamp`, `svix-signature` (space-delimited `v1,<base64>`); signed content `${svix-id}.${svix-timestamp}.${raw body}`; HMAC-SHA256 with the base64-decoded part of the `whsec_` secret; constant-time comparison; the RAW body; a timestamp tolerance chosen by the integrator (300 s here, the default of Svix's libraries). Retry schedule: immediately, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (about 27 h 35 min).
- Events used: `email.sent`, `email.delivered`, `email.bounced` (`bounce.type` and `subType`), `email.complained`, `email.failed`, `email.suppressed`; payload `{ type, created_at, data: { email_id, tags, bounce, ... } }`.

**Not documented on the pages read, so NOT assumed (each is an activation check):**

1. Whether Resend **preserves our `Message-ID`, `In-Reply-To` and `References`** sent as custom `headers` (the platform threads customer replies on them). If it rewrites or rejects `Message-ID`, sending must change before activation.
2. That a **retry of a webhook carries the same `svix-id`** (Resend states it for its inbox events; the adapter uses the id as the replay and event key) and **is re-signed with a fresh timestamp** (follows from a minutes-long tolerance and hours-long retries; declared in `RESEND_REPLAY`).
3. The exact **bounce `type` values**: the page shows `Permanent` and `Temporary`; the adapter treats ONLY exactly `Permanent` as a bounce (which suppresses the address) and ignores everything else, including `Transient`, `Undetermined` and a missing type.
4. **Receiving mail** is implemented in Phase F (see "Resend inbound mail" below) and held for review; what the documentation does not establish is listed there and is a sandbox check.
5. Whether `tags` come back on every event as an object (the adapter cross-checks `send_id` when present and ignores it otherwise).
6. A **lookup of a send by idempotency key**: none is documented, so none is declared (`lookupByKey: false`). An ambiguous send is resolved only by retrying with the same key within the 24-hour window; if the budget ends first it stays `UNKNOWN` for an operator.

**Duplicate prevention, stated honestly.** The platform's retries reuse the same `Idempotency-Key` and an identical body, and its whole retry horizon (about an hour) is far inside Resend's documented 24 hours, so a retry after a timeout returns the original email instead of sending a second one. That is Resend's documented behaviour, not exactly-once delivery: a key older than 24 hours, a payload that changed between attempts (a `409`, classified ambiguous, never resent) or an undocumented provider bug is outside what this design can prove.

**Activation steps (a separate, reviewed change; none of them is done):**

1. In a Resend SANDBOX account: verify the sending domain (SPF, DKIM, DMARC) and create a webhook endpoint for `/api/email/inbound`; store the API key and signing secret in the deployment's secret store (never a file in the repository).
2. Run the sandbox checks above (1 to 6) with real requests, record the results in `docs/email-provider-evidence-resend.md`, and fix any adapter assumption that fails.
3. Complete the inbound sandbox verification below (and build the held-mail review actions), or decide that replies are handled elsewhere.
4. Only then set the adapter's readiness to `verified` with that evidence path, and set `EMAIL_PROVIDER=resend` and the credentials in staging first.
5. Re-run `npm run email:check-config -- --production` for both roles and watch `/api/health/email` and the email alerts before real customers are reachable.

### Inbound activation gate (Phase H)

Receiving is gated separately from sending. `EmailProvider.inboundReadiness` (Resend: `declared`, no evidence) is judged by `assessInbound`: in production received mail is accepted only for `verified` with evidence. An authentic `email.received` is otherwise NOT processed: a pointer (provider email id and notification key, no content) is durably quarantined and only then acknowledged (200 `quarantined`; a 5xx when it could not be recorded), and a reconciler processes the pointers once the gate opens (`email_inbound_refused_total`, [email-inbound-acknowledgement.md](email-inbound-acknowledgement.md)). An organization cannot be switched on, and `/api/health/email` reports `inbound: "unverified"`. The plan, the evidence record and the activation criteria are in [email-inbound-sandbox-verification.md](email-inbound-sandbox-verification.md) and [email-provider-evidence-resend.md](email-provider-evidence-resend.md). **Nothing has been verified against the real Resend; the gate is closed.**

### Resend inbound mail (Phase F): built, tested against a MOCK, held for review, not activated

Inbound capability and outbound readiness are separate: the adapter's readiness stays `declared` (production refuses to SEND with it) and nothing here marks it verified.

**Verified from Resend's documentation** (resend.com/docs/webhooks/emails/received, .../api-reference/emails/retrieve-received-email, .../dashboard/receiving/*):

- Inbound mail arrives as an `email.received` webhook (same Svix signature as every other Resend event, same endpoint `/api/email/inbound`, same `svix-id` retry semantics). **The webhook carries metadata only** ("Webhooks do not include the email body, headers, or attachments") and must be followed by an API call: `GET https://api.resend.com/emails/receiving/{id}` with the Bearer key (`?html_format=cid` keeps inline images as `cid:` references instead of base64).
- The webhook `data` has `email_id`, `created_at`, `from` (bare address), `to`, `cc`, `bcc`, `received_for`, `message_id`, `subject` and attachment metadata. The API response adds `text`, `html`, `headers` (an object keyed by lower-case header name, string values), `reply_to`, `authentication` (`spf`, `dkim`, `dmarc` VERDICTS: `pass`, `fail`, `gray`, `processing_failed`, `unknown`), `raw` (a signed download URL with an expiry) and attachments with `id`, `filename`, `content_type`, `content_disposition`, `content_id`, `size`.
- `received_for` is "recipient addresses taken from the `for` clause of the `Received` headers". Attachments are retrieved through a separate API with a `download_url` valid for one hour.
- Resend receives mail for any address at a domain with its MX record, or at the account's `<id>.resend.app` subdomain.

**How the platform uses it** (`resend-webhook.ts`, `resend-inbound.ts`, `resend-provider.ts`; everything after the fetch is the existing pipeline):

1. The signed `email.received` event is verified like any Resend event (raw body, constant-time, 300 s tolerance, size limit first). Only `email_id` is read from it, and only if it is made of the characters Resend ids use (it becomes a URL path segment). Nothing else in the notification (sender, recipients, organization fields) is trusted or used.
2. The replay ledger is checked (`resend:<svix-id>`), then the message is fetched by that id. A response about any other id, or one that does not match the documented shape, is never believed.
3. The response is normalized and handed to `ingestInboundEmail`: routing, customer and thread matching, per-organization limits, the held queue and the duplicate check are the platform's own and unchanged.
4. Only then is the ledger entry written, so a message is never acknowledged before it is durably stored. A database failure is a 500 and Resend retries.

**Routing.** The organization is decided by `received_for` and nothing else, resolved against the platform's own table of enabled, verified support addresses (exact match; at most five organizations per message, each with its own isolated copy). `to`, `cc`, `bcc`, `reply_to` and every header or metadata field are display data and never route. A message with no `received_for` (several recipients have no single `for` clause) is acknowledged and ignored (`fetch_unroutable`): an organization is never guessed. Unknown, disabled and unverified addresses are ignored (`unknown_recipient`). Plus-addressing is not interpreted (`help+tag@...` matches nothing); forwarded mail is whatever the headers say, never a source of routing.

**Every Resend message is held for review, by design.** The platform's sender-authentication contract (`sender-auth.ts`) accepts only the DOMAIN that passed SPF or DKIM, and deliberately has no DMARC field, so the platform decides alignment itself. Resend documents verdicts, not domains, so `extractSenderAuth` reports `none` for every message (including `dmarc: pass`): the message lands in `email_held_messages` as `UNAUTHENTICATED_SENDER` and never becomes a customer, conversation or message. Staff review it through the held-mail review API (Phase G: list, classify, reject, explicit convert; see docs/email-operations.md), so a held message is actionable but only by a person; owners and admins can also review it in **Inbox > Held email**. Replace `extractSenderAuth` (the one place) when the sandbox shows where trustworthy domain evidence comes from. Since Phase H the provider's verdicts (`spf`, `dkim`, `dmarc`: pass, fail, gray, processing_failed, unknown; a missing entry is `absent`, anything else `unrecognized`) are stored as INFORMATION for the reviewer (`authDetail.providerVerdicts`, `authDetail.evidence = "provider_verdicts_only"`): missing evidence is thereby told apart from a failed check, and nothing in the platform's decision reads them. A sender-written `Authentication-Results` header is never read.

**Supported formats and limits.** Plain text (preferred) or HTML reduced to plain text in one linear pass (scripts, styles and markup dropped; never rendered); subject cut to 500 characters, body to the platform's bounds, at most 50 recipients, references and attachments; control characters removed; response bodies over 5 MB refused. Unsupported or hostile content never fails the webhook: it is cut or dropped.

**Attachments: metadata only, deliberately.** The platform has no attachment storage and the documentation does not state the origin or authentication of `download_url`, so NOTHING is downloaded: not attachments, not `raw.download_url`, not any URL in the body. Name, type and size are cleaned and stored as metadata (the existing behaviour). Tests assert that the only request ever made is the documented fetch by id.

**Idempotency and retries.** The provider message id `resend:<email id>` is unique per organization across stored and held mail, so the same message announced twice (two `svix-id`s) or delivered concurrently is stored once; the same `svix-id` is a duplicate by the ledger. Everything that is not PROVEN permanent is retried: the webhook answers 503, records nothing and Resend retries (its schedule runs about 27 hours). That is 404 (not available yet), 401 and 403 (our credential or its scope), 400 (Resend documents a 400 `validation_error` for an invalid or deleted key on non-sending endpoints, so a 400 is more likely our key than the request), 409 (`resource_locked`: "retry after a short delay"), 429, 5xx, undocumented statuses, a transport error, a timeout and a redirect. Only these are permanent (acknowledged, recorded as `IGNORED`, counted in `email_fetch_permanent_total`): 422 (documented `invalid_parameter` / `missing_required_*`: `fetch_rejected`), 403 `email_above_quota` (documented: the received email "was over quota when received", not retryable: `fetch_over_quota`), a malformed or oversized response (`fetch_malformed`, `fetch_too_large`), an unusable sender, and an unroutable message (`fetch_unroutable`). Every failed fetch is also counted by coarse kind in `email_fetch_failure_total` (credential, not_found, rate_limited, server, redirect, transport, over_quota, rejected, other) so a rotated key is told apart from an outage. (Before Phase H every other 4xx, including 400 and 409, was treated as permanent, which would have silently dropped mail after a key rotation.)

**Documented prerequisites that matter for receiving** (resend.com/docs/api-reference/errors): receiving needs a FULL-ACCESS API key (a send-only key gets 401 `restricted_api_key`); sent AND received emails count toward the daily and monthly quota (429 `daily_quota_exceeded` / `monthly_quota_exceeded`); a message received over quota cannot be retrieved later (403 `email_above_quota`).

**Bounce hygiene.** Unchanged and re-tested through this path: auto-replies, bulk and list mail, null return paths and failure reports (from the response's `headers`) are dropped by the platform's classification; a bounce-like inbound message never becomes a delivery receipt or a suppression; only a signed `email.bounced` event does.

**Not verified in the documentation read, so NOT assumed (add to the sandbox checks below):** the shape of repeated headers inside `headers` (the response shows an object with string values; lists are tolerated, anything else is "unknown"); whether `received_for` is present for every ordinary message and how it behaves for several recipients, BCC and forwarding; that Resend's own `Received` header, not a sender-supplied one, supplies it; the maximum inbound message and attachment size; how Resend treats spam; whether `authentication` or any header carries the domains that passed SPF/DKIM; what `message_id` looks like (with or without angle brackets: both are accepted).

**Sandbox verification (a separate, approved step; none is done):**

1. Add the platform domain's MX record in a Resend SANDBOX account and register the webhook endpoint for `email.received` with its signing secret. Send real test messages from several mail providers.
2. Record the real `email.received` payload and the real `GET /emails/receiving/{id}` response (redacted) in `docs/email-provider-evidence-resend.md`; compare every field used here.
3. Check `received_for` for a single recipient, several recipients, BCC, forwarding, an alias and a plus-tag, and decide the routing rules from what it really contains.
4. Find the real source of sender-domain evidence; then change `extractSenderAuth`, add tests with the real shapes, and build the held-mail review actions.
5. Decide attachment storage (or keep metadata only) and, if downloading is wanted, document the URL origin and authentication first.
6. Only then consider the readiness change in the activation steps above.

## What each declaration means, and the evidence it needs

| Declaration               | Meaning                                                                                                                               | Evidence needed before it may be set                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idempotentByKey`         | a second request with the same key is refused and answered with the original result, **including while the first is still in flight** | provider documentation AND a sandbox test: same key twice sequentially, and twice concurrently, one delivery; what the second call returns                                                |
| `keyRetentionMs`          | how long a key is remembered; must be at least `requiredKeyRetentionMs()` (twice the platform's retry horizon, about 1 hour today)    | documentation of the retention; a test after a delay is not practical for long periods, so the documented figure must come from the provider's own reference, quoted in the evidence file |
| `lookupByKey`             | `findSendByKey` exists                                                                                                                | the endpoint, its authentication, and what it returns for a key never sent, a key accepted a moment ago, and a key long ago                                                               |
| `lookupConsistency`       | `strong`: an accepted send is visible at once; `eventual`: it may be missing for up to `lookupSettleMs`; `none`: nothing reliable     | measured: accept N sends, query immediately, record the worst delay until all are visible; `strong` needs documentation that guarantees read-your-writes, not just a good measurement     |
| `lookupSettleMs`          | eventual only: the longest an accepted send stays invisible                                                                           | the measurement above with a generous margin, or the provider's stated bound                                                                                                              |
| `lookupRetentionMs`       | how long the lookup remembers; after it, "not found" proves nothing. At least the settle window plus one hour                         | documentation (event/log retention for the plan in use)                                                                                                                                   |
| `lateAcceptanceCeilingMs` | the longest, counted from the moment the request is sent, that the provider may still accept it after we stopped waiting              | the provider's own server-side request timeout; if it is not documented, **leave it `null`**: the provider is then lookup-unusable and every ambiguous send stays `UNKNOWN`               |

Also required, and not expressible as a number:

- **Message-ID preservation**: our `Message-ID`, `In-Reply-To` and `References` arrive unchanged on the wire (inspect a delivered message).
- **Signed webhooks and replay**: algorithm and what it covers, freshness window, retry horizon, replay key stability (see [email-adapter-contract](email-adapter-contract.md)).
- **Receipts**: which events exist, what "delivered" means, ids stable across retries, bounce latency, and that the provider message id is unique.
- **Bounce and complaint semantics**, and what the provider suppresses on its own.
- **Credentials**: stored in the deployment's secret store (not `.env` files in the repository), least privilege (send and lookup only, no account administration), a documented rotation procedure, and what happens to in-flight sends during rotation. Since Phase D the variables are declared and validated (see "Configuration contract" below); `EMAIL_PROVIDER` still accepts only `fake`.
- **Provider rate limits and quotas** against the platform's own limits (`EMAIL_OUTBOUND_*`, see [email-operations](email-operations.md)); the platform's limits must be lower, so the provider's are never the first line of defence.
- **Monitoring**: the metrics and alerts for the provider's error classes are wired before traffic.

## How the platform resolves an ambiguous send with a given provider

`reconciliationMode` (`src/server/email/outbound-state.ts`) derives one of three modes. The timeline of a request that timed out:

1. **`idempotent`** (declared, with enough key memory): retry with the same key. A late original acceptance is refused by the provider.
2. **`lookup`** (a lookup that is trusted: stated consistency, retention and late-acceptance bound): the lookup is asked at once; **found** is `SENT`. **Not found** is believed only when (a) the settle window `lateAcceptanceCeilingMs + lookupSettleMs` has passed since the request was sent, and (b) the lookup still remembers (`lookupRetentionMs`). Before the window the send **stays `PROCESSING`** (no resend); its lease is long enough (`leaseFor`) that recovery asks again after the window. After the retention it becomes `UNKNOWN`.
3. **`none`**: the send becomes `UNKNOWN` and is never resent.

A call is only **started** while at least the settle window of the lease remains, so an expired lease always means the window has passed.
The platform **never assumes cancellation**: it hands the adapter an `AbortSignal` when it stops waiting, and ignores whether the adapter honoured it.

### Safest policy for a provider with no lookup and no idempotency

Select neither: `NO_SENDING_GUARANTEES`-style declarations are accepted (the platform stays safe), but every timeout then ends `UNKNOWN`, which needs a human, and a
duplicate is possible only if staff write a second reply. If that operational cost is not acceptable, **do not enable email for that provider** until it can
be asked or deduplicated. Never use `operator_confirmed_not_sent` as a substitute for an automatic policy.

## Checklist (copy into `docs/email-provider-<name>.md` and link it from `readiness.evidence`)

- [ ] Idempotency: sequential and concurrent duplicate sends, key retention figure quoted.
- [ ] Lookup: found / not found / long ago; consistency measured; retention quoted.
- [ ] Late acceptance ceiling quoted from the provider's request timeout (or left unknown).
- [ ] Message-ID, In-Reply-To, References preserved (inspected).
- [ ] Webhook signature, freshness, replay key, receipt mapping, bounce semantics.
- [ ] Credentials: storage, least privilege, rotation, revocation.
- [ ] Rate limits and quotas compared with `EMAIL_OUTBOUND_*`.
- [ ] The shared contract suite (`tests/helpers/email-provider-contract.ts`) passes against the adapter with a harness.
- [ ] Sandbox end-to-end with a real domain (needs DNS access, which does not exist yet).
- [ ] `readiness` set to `verified` with the evidence path, in the same change that adds the adapter and its `EMAIL_PROVIDER` value.

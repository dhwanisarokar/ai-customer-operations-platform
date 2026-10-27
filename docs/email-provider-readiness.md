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
4. **Receiving mail** (`email.received` and the retrieve-received-email API): not documented well enough to build on. The adapter therefore ignores `email.received`, and `ensureAddress` returns `receiving_not_supported`, so no organization can be switched on for a channel that could send but never receive the customer's reply. Activation includes building and verifying inbound.
5. Whether `tags` come back on every event as an object (the adapter cross-checks `send_id` when present and ignores it otherwise).
6. A **lookup of a send by idempotency key**: none is documented, so none is declared (`lookupByKey: false`). An ambiguous send is resolved only by retrying with the same key within the 24-hour window; if the budget ends first it stays `UNKNOWN` for an operator.

**Duplicate prevention, stated honestly.** The platform's retries reuse the same `Idempotency-Key` and an identical body, and its whole retry horizon (about an hour) is far inside Resend's documented 24 hours, so a retry after a timeout returns the original email instead of sending a second one. That is Resend's documented behaviour, not exactly-once delivery: a key older than 24 hours, a payload that changed between attempts (a `409`, classified ambiguous, never resent) or an undocumented provider bug is outside what this design can prove.

**Activation steps (a separate, reviewed change; none of them is done):**

1. In a Resend SANDBOX account: verify the sending domain (SPF, DKIM, DMARC) and create a webhook endpoint for `/api/email/inbound`; store the API key and signing secret in the deployment's secret store (never a file in the repository).
2. Run the sandbox checks above (1 to 6) with real requests, record the results in `docs/email-provider-evidence-resend.md`, and fix any adapter assumption that fails.
3. Implement and verify inbound (item 4) or decide that replies are handled elsewhere.
4. Only then set the adapter's readiness to `verified` with that evidence path, and set `EMAIL_PROVIDER=resend` and the credentials in staging first.
5. Re-run `npm run email:check-config -- --production` for both roles and watch `/api/health/email` and the email alerts before real customers are reachable.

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

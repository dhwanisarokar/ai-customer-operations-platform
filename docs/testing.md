# Testing

- **Unit/integration:** Vitest (`npm test`). Tests live beside source as `*.test.ts(x)`; cross-cutting
  tests and setup in `tests/`. React Testing Library + jest-dom are configured for component tests.
- **Browser tests** use Playwright and a Clerk development session. See [browser setup](#browser-playwright-tests).

## Priorities

Authorization and tenant isolation, validation failures, AI agent execution, workflow execution, job
retries, webhook idempotency, subscription state changes. Coverage is a signal, not a target.

## Layers

- **Unit** (always run): permission matrix, slug and schema validation, API error mapping, env.
- **Integration** (`tests/integration`, need PostgreSQL): route handlers are invoked directly and run
  against a **real database** through the real services and repositories. Only two things are
  replaced: the Clerk session (`getIdentity`) and the active-organization cookie, via
  `tests/helpers/mocks.ts`. Tenant isolation, RBAC, ownership transfer (including a concurrent race)
  and DB constraints are covered here.

## Running integration tests

```bash
docker compose up -d
createdb ai_ops_test   # or any throwaway database
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ai_ops_test npm run db:deploy
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ai_ops_test npm test
```

Without `TEST_DATABASE_URL` the integration suites are **skipped** (reported as skipped, never
faked). The tests `TRUNCATE` the users/organizations/memberships tables; never point them at a
database you care about. CI runs them against a Postgres service container.

## Not yet covered

Interactive sign-in and sign-up forms. The browser suite uses Clerk test sign-in.

## Customer suites (Phase 2)

All run against real PostgreSQL via the route handlers, services and repositories; only the Clerk
session and cookie are doubled (`tests/helpers/mocks.ts`, fixtures in `tests/helpers/tenants.ts`).

| File                                       | Covers                                                                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration/customers.test.ts`            | Create/read/update/archive, normalization, tenant-aware duplicates, validation 400s, transaction rollback, activities, RBAC, restore.                                |
| `integration/customers-isolation.test.ts`  | Cross-tenant read/update/archive/activities/notes/tags (404, no side effects), foreign tag assignment, organizationId tampering, forged active org, multi-org users. |
| `integration/customers-query.test.ts`      | Pagination (no overlap, ties), search (fields, phone digits, tokens, wildcards), filters, sorting, archived handling.                                                |
| `integration/customer-tags-notes.test.ts`  | Tag catalogue and assignment, duplicate handling, notes, timeline ordering, `lastActivityAt`/`updatedAt` semantics, Customer 360 shape.                              |
| `integration/customer-constraints.test.ts` | Unique indexes, composite FKs (cross-tenant inserts rejected by the database), CHECK constraints, cascades.                                                          |
| `src/features/customers/*.test.*`          | Normalization, Zod schemas, list URL helpers (unit); timeline and form behaviour (React Testing Library, jsdom).                                                     |

The browser suite visits a customer profile through a linked inbox conversation. Customer editing remains outside that suite.

## Conversation suites (Phase 3)

Same approach as the customer suites: route handlers, services, repositories and PostgreSQL run
for real; only the Clerk session and the active-organization cookie are doubled.
Fixtures: `tests/helpers/conversations.ts`.

| File                                           | Covers                                                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `integration/conversations.test.ts`            | Create (with/without first message), validation 400s, archived/foreign customer, read, PATCH, every status transition and `closedAt`, assignment rules per role, Customer 360. |
| `integration/conversation-messages.test.ts`    | Sender identity, spoofed fields, internal-note separation and non-leakage, resolved/pending lifecycle rules, per-member unread, cursor pagination, events.                     |
| `integration/conversations-query.test.ts`      | Pagination, search, status/priority/assignee/customer/channel filters, sorting, unread in the list, and a **no-N+1 check** (same query count for 2 and 25 rows).               |
| `integration/conversations-isolation.test.ts`  | Org A vs org B for every endpoint: read, messages, internal notes, send, status, priority, assignment, create, cursors, tampering, forged active org.                          |
| `integration/conversation-constraints.test.ts` | Composite FKs (cross-tenant inserts rejected), assignee must be a member, CHECK constraints, cascades, member removal handling, index definitions.                             |
| `integration/inbox-ui.test.tsx`                | Server-renders the real inbox detail, list and Customer 360 section against real data (no Clerk session needed).                                                               |
| `src/features/conversations/*.test.*`          | Zod schemas, transition rules, inbox URL params, event wording (unit); composer, controls, timeline (React Testing Library).                                                   |

### Browser (Playwright) tests

This local suite checks signed-out API access, the dashboard period selector, mobile navigation and the Team page. It then follows a converted email through the review history, inbox and customer profile. It uses Clerk development authentication and an isolated browser context. It does not exercise password entry, MFA, or conversion writes. It runs separately from Vitest and CI.

Use a dedicated Clerk development instance. Put its test keys in `.env` and keep the database and Redis settings in `.env.sandbox`. Start the sandbox services. The authenticated walkthrough expects the existing converted Test 001 fixture in the Resend sandbox organization, including its two audit records and the Sandbox Customer 001 profile. It does not seed, migrate or truncate databases. Never run the Vitest integration suite against this fixture.

From the repository root using Bash or Git Bash, run the following after stopping any other Next.js development server in this checkout.

```bash
npx playwright install chromium
bash scripts/sandbox-run.sh npm run test:browser
```

To use an installed Microsoft Edge instead of downloading Chromium, run `BROWSER_CHANNEL=msedge bash scripts/sandbox-run.sh npm run test:browser`.

The runner starts Next.js on localhost port 3187 with AI and email credentials disabled. It creates a temporary Clerk test user, a temporary Clerk organization for instances requiring organization membership, and an administrator membership in the local sandbox. It removes all three during cleanup. If interrupted, verify cleanup in the development instance and sandbox database. The test uses no Resend credentials or public tunnel. Keep test results private because failure reports can contain page text.

### Test database safety

`tests/helpers/db.ts` refuses to run against a database whose name does not contain "test", because
the helpers `TRUNCATE` tables. Never point `TEST_DATABASE_URL` at a development or hosted database.

## Knowledge base and AI suites (Phase 4)

**Gemini is never called by automated tests.** `tests/helpers/ai.ts` provides a deterministic fake
`AIProvider`: hash-based bag-of-words embeddings (texts sharing meaningful words are similar), a
scripted/default model that answers from the first retrieved source, call recording, injectable
failures (provider error, invalid embedding size, count mismatch, delays) and configurable token
usage. The vitest config sets `GEMINI_API_KEY` to empty, so a key in your shell cannot leak into a
test, and lowers `RAG_MIN_SIMILARITY` to suit the fake embeddings. Everything else (services,
repositories, Prisma, **real PostgreSQL with pgvector**) runs for real.

pgvector is required for the integration tests: the CI service container is `pgvector/pgvector`,
and locally use a PostgreSQL that has the extension (the migration runs `CREATE EXTENSION vector`).

| File                                        | Covers                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration/knowledge.test.ts`             | CRUD, validation, list/search/filter/sort/pagination, publish/unpublish/archive/delete, chunk + 768-dim embedding creation, stale-chunk invalidation on edit, failed embedding leaves consistent state, concurrent edit (409), RBAC, tenant isolation.                                                               |
| `integration/knowledge-search.test.ts`      | Similarity ordering and scores, threshold, limit, published-only, stale-version exclusion, cross-organization isolation, no embeddings exposed.                                                                                                                                                                      |
| `integration/knowledge-constraints.test.ts` | Composite FK (cross-tenant chunk rejected), vector dimension enforced by PostgreSQL, CHECK constraints, cascades.                                                                                                                                                                                                    |
| `integration/ai-draft.test.ts`              | Draft returned with sources and nothing stored (no message, counters or events), sending a draft creates one ordinary agent message, uncertainty without knowledge, context contents and bounds, internal notes excluded, tenant isolation, preconditions, failure modes, concurrency, prompt-injection regressions. |
| `integration/knowledge-ui.test.tsx`         | Server-renders the knowledge table and the compose box with an AI suggestion ("Based on: ...") from real data.                                                                                                                                                                                                       |
| `src/server/ai/**/*.test.ts`                | Provider (SDK mocked): generation, usage mapping, errors, timeouts, empty/blocked output, embedding batching/format/dimensions; config; embedding validation; prompts and sanitization; context bounds; the agent pipeline with injection cases.                                                                     |
| `src/features/knowledge/*.test.*`           | Chunking (determinism, overlap, limits), schemas, list params, form and action components.                                                                                                                                                                                                                           |

### Real Gemini smoke test (manual)

`npm run ai:smoke` makes exactly 3 real requests (embed 2 documents, embed 1 query, generate 1
structured reply) with the key from `.env`, prints scores/latency/usage and never the key. It is
not part of `npm test` or CI. During development it also uncovered the batching pitfall described
in [rag.md](rag.md).

## Server-state suites (Phase 4.5)

- `tests/helpers/query.tsx` — `createTestQueryClient` (no retries, no gc delay, isolated per test),
  `renderHookWithQuery`, `renderWithQuery`, and `mockApi(routes)` which stubs `fetch` per
  `"METHOD /path"` and records calls. Gemini is never called; AI endpoints are mocked at the HTTP edge.
- Hook tests (`src/features/*/hooks/*.test.tsx`) cover queries (keys, pagination/filters preserved),
  mutations, optimistic update + rollback + race handling, the outbox (pending/failed/retry/discard)
  and AI pending/success/failure.
- Component tests render real components against the stubbed API (`conversation-pane`, controls,
  composer, ask-ai). Integration SSR tests render the client views with `serialize`d real-DB data.

## Conversation policy suites (Phase 4.6)

- `src/server/ai/policy/classifier.test.ts` — normalization and intent classification (greetings in
  many spellings, support questions incl. greeting + question, out-of-scope, injection, precedence).
- `tests/integration/ai-conversation-policy.test.ts` — through the real route with the fake provider:
  small talk, off-topic and injection make **zero** embedding/generation calls; support questions still
  run RAG and cite the real source; unknown questions stay ungrounded; all results are drafts and nothing is stored.
- `conversation-timeline-ai.test.tsx` — no source line for small talk, disclaimer for out-of-scope.
- The model-level injection regression tests in `ai-draft.test.ts` use phrasings that pass the policy
  filter on purpose, so the layered model defenses stay covered.

## AI draft and human review (Phase 4.9)

- `ai-draft.test.ts` (integration): the endpoint returns `{ draft, grounded, intent, sources }`, stores
  nothing, leaves counters/events untouched, and sending the draft through `/messages` creates exactly
  one ordinary `USER` message.
- `conversation-pane.test.tsx`: suggestion pre-fills the single compose box with source/warning, no message in the history,
  edit and discard create nothing, asking again replaces the draft, Send to customer goes through the
  optimistic outbox (one sent message), AI failure leaves no draft.
- `ask-ai-button.test.tsx` and the hook tests cover pending, success and failure of the mutation.

## AI tools and approval (Phase 5)

- `src/server/ai/tools/registry.test.ts`: registry contents, risk/permission mapping, strict input
  schemas (no organization/user/permission fields, no arbitrary change fields), declarations.
- `tests/integration/ai-tools.test.ts` (real PostgreSQL, fake provider): read tools and their explicit
  shapes, cross-tenant isolation, fake `organizationId`, unknown tool and invalid arguments, RBAC with a
  custom registry, risk policy (mutations create pending approvals and change nothing), the approval
  lifecycle (approve, reject, expire, double execution, concurrent double click, failure, tenant
  isolation, database CHECKs), audit rows, the API routes, and the AI draft flow with scripted function
  calls (read tool result reaches the draft prompt, mutation pauses for approval, 5-call limit, prompt
  injection cannot execute or cross tenants).
- `src/server/ai/gemini/provider.test.ts`: function-calling adapter (declarations only, automatic
  function calling disabled, tool results as one user turn, safe errors).
- `ai-approval-cards.test.tsx` and `conversation-pane.test.tsx`: pending card, exact change text,
  approve (loading, single call, result), reject, expired (no buttons), server refusal, failed
  execution, dismiss, and the card appearing after Ask AI.
- `FakeAiProvider.toolScript` scripts what the model REQUESTS; the application's decision is what is
  under test. Real Gemini is never called.

## Live Gemini smoke test (manual)

`npm run ai:tools-smoke` exercises real function calling (profile question -> `getCustomer`, change
requests -> `updateCustomer` / `changeConversationStatus`, general question) and the drafting prompt
with tool results. It needs `GEMINI_API_KEY`, makes ~15 requests, never touches the database and is
never part of `npm test`. The mocked adapter tests in `src/server/ai/gemini/provider.test.ts` pin the
exact `@google/genai` request/response structures (`functionCall`, `functionResponse`, thought
signatures, multiple calls) and are typed against the installed SDK.

## Who may ask for a change (Phase 5 follow-up)

`ai-tools.test.ts` ("who asked") proves with the real draft route that a CUSTOMER message (and one logged
via Log customer message) creates an `updateCustomer` approval, while an agent Reply, an internal note, an
AI message, an already-answered request and an unrelated later customer message do not, even when the
scripted model asks for the change anyway; Ask AI still returns a draft. `provenance.test.ts` covers the
trailing-customer-run and value checks. `npm run ai:tools-smoke` includes live scenarios for
agent-authored text and a genuine customer request.

Regression `2b`/`2c` in `ai-tools.test.ts` and the staff-last cases in `prompts.test.ts` / `agent.test.ts` cover the draft for a staff-authored action-like message (no mutation, no approval, no "cannot" / "a team member will handle it" / "done"), and that a genuine customer request keeps the normal flow.

## Automations (Phase 6)

- Unit: `src/server/automation/conditions.test.ts` (operators, validation, evaluation, sanitizing),
  `registries.test.ts` (trigger and action registries, definition validation) and
  `queue/memory.test.ts` (dedupe, bounded retries, backoff, unrecoverable errors).
- `tests/integration/automations.test.ts` (real PostgreSQL, in-process queue): the acceptance scenario,
  replay idempotency (+ the database unique key), disabled automations, every trigger, failed
  transactions emit nothing, no loops, cross-tenant isolation, failed/permanent/transient actions, retries
  with partial progress, racing workers, stale-lock takeover, creator role re-checked at run time,
  unreachable queue, the whole API (CRUD, validation, fake `organizationId`, RBAC, tenant 404s, dry run).
- `tests/integration/automation-bullmq.test.ts`: the real BullMQ driver (delivery, dedupe, retry with
  backoff, unrecoverable) and an end-to-end run. **Skipped unless** `TEST_REDIS_URL` points at a throwaway
  Redis database 15 (the test flushes it): `TEST_REDIS_URL=redis://127.0.0.1:6379/15 npm test`. The
  ordinary suite needs no Redis.
- `src/features/automations/components/automations-ui.test.tsx`: builder, validation problems, trigger
  changes, read-only mode, list toggle, history and run details.

## Web chat widget and realtime (Phase 7)

- `tests/integration/widget.test.ts` (real PostgreSQL, calls the route handlers): settings and RBAC,
  invalid/disabled keys, origin allowlist, session start/resume/expiry/revocation, token hash storage,
  conversation creation and idempotency (`clientMessageId`, concurrent retries), visitor-authored messages,
  rejected client-supplied sender/org/customer, size/length validation, cross-visitor and cross-organization
  404s, internal notes never visible, identity resolution (normalized email, no duplicates, no cross-org
  link, existing customers untouched), handoff and claim, automation trigger from a visitor message, rate
  limits (429 + `Retry-After`), realtime routing (Visitor A vs B, org A vs org B, internal notes) and SSE
  authentication.
- `src/server/widget/widget.unit.test.ts`: key/token generation and hashing, schemas, origin
  normalization, rate limiter, channel authorization.
- `src/features/widget/components/*.test.tsx`: widget states (loading, unavailable, welcome, create,
  sending/failed/retry with the same id, handoff, reconnecting, expired-session recovery), SSE parsing, and
  the settings form. `use-inbox-realtime.test.tsx`: stream + reconnect reconciliation.
- Not covered: the widget in a real browser, the iframe loader, a real
  multi-instance Redis pub/sub run.

## Public widget isolation and browser check (Phase 7 follow-up)

- `src/proxy.test.ts`: the middleware matcher skips `/widget/*` and `/api/widget/*` but still matches
  `/dashboard`, `/api/me`, `/api/conversations`, `/api/widget-settings`, `/api/realtime/inbox`...; widget code
  imports nothing from Clerk; only `(app)/layout.tsx` has `ClerkProvider`.
- `chat-widget.test.tsx` also checks that React StrictMode opens exactly one visitor session.
- `src/server/redis-ready.test.ts`: the first Redis command waits for the connection.
- Manual real-browser check (Chrome driven by a throwaway playwright-core outside the repo, against a
  scratch database and Redis): a standalone HTML file with only the snippet loads the iframe with no Clerk
  request, a visitor chats, an agent reply (another process, via Redis) arrives live, handoff, internal
  note stays hidden, reload restores history. The agent side used the real services, not the signed-in
  dashboard UI (no Clerk credentials were available).

## Customer-facing AI and widget UI polish (Phase 7 follow-up)

- `tests/integration/customer-ai.test.ts` (real PostgreSQL, fake AI provider): answer from published
  knowledge shown to the visitor, small talk / off-topic / injection without a model call, no knowledge ->
  fallback offering a person (no handoff), ungrounded and leaked answers replaced, explicit request / accepted offer / unrelated "yes" / AI text is not consent / button / silence after handoff / duplicate handoff processing, internal notes /
  metadata / customer record never in the prompt, no tools or mutations, provider failure (retry, then safe
  fallback) and malformed output, realtime listener failure, AI off by default, duplicates (retried
  message, same job twice, concurrent workers), newest-message rule, handoff / assignment / human reply
  silence the AI, late answer discarded after a takeover, realtime only after persistence, tenant isolation.
- `tests/integration/customer-ai-bullmq.test.ts`: the same flow through real BullMQ + Redis (skipped without
  `TEST_REDIS_URL`).
- `src/server/ai/agent/customer-agent.test.ts`: customer-mode prompt/schema, no profile, fallback, account
  data, no handoff field, leak, malformed output, provider failure; the draft mode stays unchanged.
- `src/features/widget`: view model, derived titles, AI states, composer geometry is checked in a browser.
- Browser check (Chrome via playwright-core outside the repo, real Gemini, scratch PostgreSQL + Redis, the
  worker running): see the final report of the phase for the checks and results.

- `src/server/ai/policy/handoff.test.ts`: explicit-request and acceptance phrases and non-phrases.

## Handling mode and single handoff action (Phase 7 follow-up)

- `tests/integration/handling-mode.test.ts` (real PostgreSQL): initial mode (AI / HUMAN / in-app), visitor
  handoff, AI fallback does not switch, assignment / claim / unassign, agent reply vs note, manual and no-op
  switches, AI refused when disabled, queued job after a switch, scheduling refused for HUMAN, late answer
  discarded after a switch during generation, the atomic claim (a row-lock test and a race loop), duplicate jobs,
  resolved / reopened (AI-mode and taken-over), RBAC (member 403, anonymous 401, admin/owner), strict body,
  cross-tenant 404, and Ask AI drafts unchanged in both modes.
- `src/features/conversations/components/handling-mode-control.test.tsx`: labels, one-click switch to human,
  confirmation before AI (cancel sends nothing), server refusal shown, read-only without permission, hidden for
  non-web-chat.
- `src/features/widget/components/handoff-action.test.tsx`: exactly one action for an AI fallback, replaced by a
  status after requesting, no duplicate after reload or a realtime update, nothing after takeover, email sharing
  independent.

## Email foundation (Phase 9.1)

- `src/server/email/address.test.ts`: address normalization, local part rules, reserved names, header safety.
- `tests/helpers/email-provider-contract.ts` + `src/server/email/fake-provider.test.ts`: the shared adapter
  contract (forged, tampered-body, stale and future signatures; bounded fetch; idempotent send; header
  injection; classified failures) run against the fake provider. A real adapter must pass the same suite.
- `src/lib/env.test.ts`: email env validation, fake provider refused in production, domain format.
- `tests/integration/email-settings.test.ts` (real PostgreSQL): RBAC (401/403), the state machine, validation and
  strict bodies, platform unavailable, tenant isolation, global case-insensitive uniqueness, database CHECKs
  bypassing the service, the `EMAIL` enum and no automatic AI replies on email.
- `src/features/email/components/email-settings-card.test.tsx`: loading, unavailable, form, pending, verified,
  failed, conflict, retry and forbidden states.
- Migration data preservation was checked by applying all earlier migrations to a scratch database, seeding
  rows, applying `email_foundation`, and comparing row counts and channels.

### Inbound email (Phase 9.2)

- `src/server/email/inbound-content.test.ts`: body/subject/name sanitization and bounds, RFC id validation,
  attachment metadata, sender authentication, mail-system senders.
- `tests/integration/email-inbound.test.ts` (real PostgreSQL): the full path signed webhook -> fetch -> ingest with the fake
  provider: first email (customer, EMAIL conversation in HUMAN mode, message, email record, events), existing customer
  matching, archived/unauthenticated/ambiguous/foreign-thread holds, In-Reply-To and References threading, no subject
  threading, reopen on reply, cross-tenant Message-IDs, envelope-only routing, disabled/unverified addresses, dedupe and
  replay (including concurrent), forged/tampered/stale/foreign-secret signatures, 404 without a provider, size cap, retry
  semantics, malformed adapter output, loops, abuse bounds, atomic rollback with no events, realtime and automation
  events, no AI replies, and the database CHECKs and composite FKs when the services are bypassed.
- `tests/integration/email-inbound-audit.test.ts`: the Phase 9.2 audit regressions: sender-authentication verdict handling,
  ledger scope, retention and purge floor, event-publication failures, retries and concurrency (one automation effect, one
  reopen), exact caps under concurrent load and across organizations, streamed body limit, header/bidi/NUL sanitization,
  database CHECKs, and a guard that only the ingestion code touches held mail.
- Migration data preservation was checked the same way as 9.1 (earlier migrations, seeded rows incl. a message, then
  `email_inbound`; counts unchanged).

### Phase 9.2 hardening follow-up

- `src/server/email/sender-auth.test.ts` + `tests/helpers/email-auth.ts`: the sender-authentication contract (17 ambiguous or non-contract shapes rejected, the alignment table, 15 realistic scenarios).
- `tests/integration/domain-event-outbox.test.ts` (real PostgreSQL): atomic with the change, rollback leaves nothing, no message text stored, reopen and conversation events, automation-origin preserved, failing publisher never fails the request, reconciler republishes with the same id and the automation runs once, a partly-recorded execution is re-queued (mutation-checked), already-finished runs are not re-run, text read back for conditions, backoff and unknown types, two concurrent reconcilers, leases, email ingestion recovery, retention and DB checks.
- `src/server/observability/metrics.test.ts`, `src/server/maintenance.test.ts`, `tests/integration/email-observability.test.ts`: label safety (no addresses or text), counters per rejection/outcome/quota/saturation, per-reason held caps, gauges and alerts, one maintenance pass, the loop.
- `tests/integration/email-readiness.test.ts`, `src/server/services/background-health.test.ts`, `src/server/email/replay-policy.test.ts`: worker heartbeat, health states and route (never/ok/stale, events stuck with no worker), graceful stop, spoofed mail not consuming the quota, held-mail expiry and its floors, retention derived from the provider's replay policy, a poison event not starving others. The shared adapter contract suite now also checks replay-key namespacing, stability and uniqueness and the replay policy.
- `tests/integration/domain-events-staff-widget.test.ts`: durable staff status/priority/assignment events and the widget visitor's `customer.created`: payload, actor and order parity, nothing recorded for no-op changes, rollback of the whole change when the event cannot be recorded, a failure after the commit recovered by the reconciler with the same event id, duplicate publication and concurrent workers (one automation effect per event), automation-caused events never retriggering, concurrent updates applied in turn, tenant isolation, and the visitor race leaving one customer and one event.

### Outbound email foundation (Phase 9.3A)

- `src/server/email/outbound-state.test.ts` (30): the transition table (exactly the documented set), backoff and jitter bounds, code sanitization, the decision for each result class, and the ambiguous-outcome matrix, including a sweep proving an ambiguous outcome never becomes SENT without a lookup finding it and never FAILED except on an authoritative not-found; threading derivation.
- Shared adapter contract (`tests/helpers/email-provider-contract.ts`): declared capabilities, ambiguous results, lookup agreeing with what really happened, idempotent repeat, a dropped attempt not consuming the key.
- `tests/integration/email-outbound.test.ts` (real PostgreSQL, injected clock, a recording queue, explicit provider outcomes, no sleeps): atomic message + send + thread row; ids-only wake-up; success and persisted SENT; retry with durable backoff and identical headers; retry surviving a restart; permanent failure; exhaustion; ambiguous in four provider worlds, hung call, throwing adapter; UNKNOWN never resent over days and only confirmable; worker death before the provider, after the provider, with no lookup; stale-worker fencing (mutation-checked); takeover races; duplicate jobs and concurrent workers; lost or never-queued jobs; provider success then a database failure; tenant isolation (service, jobs, repository, composite FKs, threading); inbound-to-outbound threading round trip; production guards; send-time sender/message checks; database constraints and impossible transitions; maintenance, gauges, alerts, health; the real in-process queue end to end. Three mutations (blind resend, no attempt fence, non-atomic claim) each fail the suite.

### Staff inbox email replies (Phase 9.3B)

- `tests/integration/email-inbox-reply.test.ts` (68, real PostgreSQL, the real route handlers, fake provider, recording queue): authorized roles send; the request never calls the provider and queues an ids-only job; unauthenticated; internal notes and logged customer messages are never emailed; the plain path refuses a customer-facing staff reply on an email conversation (mutation-checked); other channels unchanged; settings off / pending / failed / missing / no provider / no customer address / resolved all refuse and roll back the message; cross-organization conversations are 404; 14 client-supplied overrides (recipient, sender, organization, subject, threading, CC, type, author...) are 400 and create nothing; recipient and sender come from persisted records; idempotency (sequential, after delivery, six concurrent requests, retry after a retry state, different content, another user, a non-email message, another conversation; mutation-checked); every delivery state as the API shows it, including UNKNOWN never resent and a provider success whose database update failed; no secrets in the payload; visibility by organization; realtime hints reach only the organization's staff and carry no content; the durable message event; inbound-to-outbound threading round trip.
- `src/features/conversations/components/email-inbox.test.tsx` (26): the composer (email wording, display-only recipient hint, a fresh key per reply, notes and logged messages are not emails), the timeline for all six states (progress, accepted without any claim of delivery, failure reasons as alerts, UNKNOWN as uncertain), no line for notes/customer/AI messages, the pane against a mocked API (only text and key are posted, a retry reuses the same key, notes use the plain endpoint, server refusals shown), and the conditional refresh (polls only while a delivery is in flight, stops when settled, never for other channels).

### Outbound email operational safety (Phase 9.4)

- `src/server/email/delivery-events.test.ts` (30): the receipt contract: strict schema (no organization, no raw provider text), the outcome model proved idempotent, commutative and monotone over every ordering of every combination, a bounce after a delivery wins and a late delivered cannot undo a bounce, acceptance never reads as delivery, correlation (unmatched, ambiguous across organizations, mismatch).
- `src/server/email/resolve-unknown-cli.test.ts` (11): the operator CLI requires an explicit attestation and offers no way to mark sent or resend.
- `tests/integration/email-outbound-ops.test.ts` (52, real PostgreSQL, injected clock, fake provider, recorded logs): the stats regression (mutation-checked); healthy waiting retries raise nothing, expired leases and backlog are distinguished; the attention view lists only overdue/stalled/unknown/failed, paginates within a cap, masks recipients and exposes no sensitive field; 401/403 and organization isolation for the view and re-check; no HTTP route can resolve as an operator, mark sent or resend (code scan); re-check found / no record / unavailable / cannot be asked / too recent / not unknown, the caller cannot choose the outcome, concurrent re-checks resolve once, audit atomic with the change; UNKNOWN never resent over days of workers, reconciler passes and re-checks; stale workers cannot overwrite a resolved send (mutation-checked); operator attestation requires identity, reason and age and can only produce FAILED; the audit table's own CHECKs and composite FK; logs carry no body, subject, address or provider id. Mutations (the old age logic, no recency guard, no UNKNOWN condition) each fail the suite.
- `src/features/email/components/email-attention-card.test.tsx` (11): the card (nothing to attend, all categories, masked recipient, unknown wording, only "Check with provider" and never a resend or mark control, re-check outcomes without overclaiming, refusal shown, pagination, permission and error states).
- Regression: the whole Web Chat, Portal, AI/HUMAN, handling-mode and automation suites run unchanged against the shared message/conversation path that now records durable events.

## Customer portal (Phase 8)

- `tests/integration/portal.test.ts` (real PostgreSQL): signed-out 401 on every route, an unlinked identity (403 and
  no data), a linked customer, unknown/disabled portal 404, email-only never grants access, the two-factor invitation
  (token + verified email), single use, expiry, cross-organization redemption, concurrent redemption, duplicate and
  conflicting links (unique constraints and composite FK), archived customers, staff identity vs. customer
  ownership, a portal identity on staff APIs, revoke, `manage_portal` RBAC and tenants, conversation creation and
  idempotency, own-only listing and plain 404s for other customers/channels/tenants, spoofed fields (400),
  size limits, safe projection (no notes/provenance), retries, status policy, pagination, AI/handling mode/handoff
  in portal conversations (and Ask AI unchanged), realtime channel isolation, automations, help center
  (published only, per organization, projection), profile (allowed fields, email takeover attempts), rate limits.
- `src/features/portal/components/portal-ui.test.tsx`: home, list, detail (message distinction, retry with the same
  id, one handoff action, thinking), new conversation, help (plain text), profile, join.
- Mutation checks were run for the email factor and the customer scope of conversation queries.

### Portal browser validation (how it was done)

A real Chrome (playwright-core, outside the repository) drove the real portal, Inbox and widget UI against the
real routes, services, PostgreSQL and Redis in a scratch copy of the app. Because no Clerk test credentials
are available, the copy replaced ONLY the identity module and the middleware with a cookie-based stand-in (the
stub is not in the repository). Everything after "who is the caller" is the real code. Clerk's own sign-in
screens were therefore not exercised.

## Phase 9.6 tests (critical email safety)

- `src/server/email/outbound-state.test.ts` (pure): `reconciliationMode`, `settleWindowMs`, `leaseFor`, the retry horizon, and `decideAmbiguous` including an exhaustive sweep of capabilities x lookup answers x attempts x settle age x claim age (nothing is retried or failed without an idempotent provider or a settled, retained, authoritative "not found"; nothing becomes SENT without a lookup finding it).
- `src/server/email/provider-policy.test.ts` (pure): every capability inconsistency is refused with its reason; production accepts only a verified provider with evidence; the fake is refused in production even when renamed.
- `tests/integration/email-outbound-reconciliation.test.ts` (real PostgreSQL, injected clock, fake provider with a lagging lookup and late acceptance): a request that lands after the timeout is not resent and ends SENT from the lookup; a lagging lookup does not look unsent; "not found" is believed only after the window; retention lapse ends UNKNOWN; the manual guard follows the provider's timing and a "no record" past retention is inconclusive; takeover races and stale attempts; a takeover keeps `lastAttemptAt`; the lease guard (no call with too little lease); database failure after acceptance; an unsafe provider is never used.
- `tests/integration/email-outbound-limits.test.ts` (real PostgreSQL): each dimension (organization minute and day, account, recipient), sliding windows, tenant isolation, exactness under concurrent requests, idempotency keys (a repeat is never counted or refused, a burst of identical requests creates one email, rotating keys is no bypass), delivery retries consume nothing, generic 429 with no tenant data, metrics labels, fail-closed behaviour, no in-memory state, configuration ceilings.
- Mutation evidence (each mutation fails at least one of these suites): believing "not found" before the window, ignoring retention, no lease guard, a takeover that moves `lastAttemptAt`, the bare 10-minute guard, no retention check on a re-check, no capability assessment, idempotent mode ignoring key memory, no limits, no advisory lock, a duplicate refused at the limit, a missing recipient or tenant filter, a fail-open limiter, production accepting a declared provider.

## Phase 9.7 tests (outbound reliability)

- `tests/integration/email-delivery-receipts.test.ts` (real PostgreSQL, fake provider): a signed delivery receipt is stored against the matched send while `SENT`, `attempts`, `retries` and the lease stay untouched, and staff see "delivered" next to the accepted state; duplicates (replayed, after the replay ledger was purged, three at once) store one event; delivered/bounced in every arrival order and concurrently end the same, with a late "delivered" kept for audit but not applied; an unknown provider message id is answered 503 and not recorded (and applies when retried after the id is stored); ambiguous and disagreeing correlations are quarantined; an organization named in the payload is ignored and the database refuses an event for another organization's send; bad signature, altered body, stale timestamp, oversized and malformed notifications are rejected without side effects.
- `tests/integration/email-suppression.test.ts` (real PostgreSQL, fake provider): a permanent bounce and a complaint suppress the normalized recipient with one audit row; accepted, delivered and rejected receipts and send-time failures (retryable and permanent) suppress nobody; duplicates, replays after a ledger purge, concurrent duplicates and out-of-order receipts leave one entry and one audit row (the first reason stays); quarantined and unmatched receipts suppress nobody; a new reply to a suppressed address is refused with a non-sensitive 409 and writes nothing, while an idempotent repeat of an earlier request is still answered; a job queued before the bounce and a retry scheduled before it are failed as `recipient_suppressed` without a provider call, a send already UNKNOWN is untouched, an unreadable suppression list sends nothing; receipts racing six send attempts end with every send either handed to the provider or failed as suppressed; the same address in two organizations is independent, one organization cannot list or lift the other's entries; administrators and owners lift with an audited reason, members are refused, concurrent lifts write one audit row, a new bounce suppresses again, lifting resends nothing; the database refuses a non-normalized address and an unaudited lift.
- `src/server/email/inbound-classification.test.ts` (pure): header-value normalization (case, comments, parameters, injected line breaks, control characters, oversized values), the null reverse path vs an absent envelope sender, `Auto-Submitted` (every machine value, `no`, repeated and conflicting values, malformed values counted and never interpreted), `Precedence` bulk/junk/list, mailing lists never classified as bounces, mail-system senders by address only, delivery-status vs other report types, a bounce keeping its other reasons, and the strict signals schema.
- `tests/integration/email-inbound-bounce-hygiene.test.ts` (real PostgreSQL, fake provider, full webhook path): genuine customer mail (with or without signals, and a reply threading to our email) is unaffected; every automated variant and every failure-notice variant is ignored with nothing stored (customers, conversations, messages, email records, held items, events, receipts, suppressions all unchanged); malformed signals prove nothing, a malformed signals object stores nothing; a notice that perfectly mimics a genuine bounce, spoofed variants, repeats, an unknown Message-ID and a notice naming another tenant's send change no send, outcome or suppression; a notice with no signals from an ordinary sender is just text and still changes no outcome; metrics and logs carry codes only; the authenticated provider notification still applies, suppresses once and survives notice emails before and after it.
- `tests/helpers/integration-env.test.ts` and `tests/global-setup.ts`: before every run Vitest prints (once, changing nothing) whether the integration suites will execute or be SKIPPED, from the environment of the Vitest process: `TEST_DATABASE_URL` missing, a database name without `test`, `TEST_REDIS_URL` missing or not database `/15`. A run that says "46 skipped" with `TEST_DATABASE_URL` unset is not a pass of those suites. Variables must be exported in the SAME shell that runs `npx vitest` (Git Bash: `export TEST_DATABASE_URL=...`; a variable set in another terminal, without `export`, or in an IDE or agent that starts its own shell is not seen). The test database must have every migration applied (`DATABASE_URL=<test url> npm run db:deploy`), or the suites run and fail on missing tables.
- `src/server/email/config.test.ts` and `readiness.test.ts` (pure, no database): the email configuration contract (off, the fake without credentials, the fake refused in production, an unknown provider malformed; a live provider's missing vs malformed variables in production and development; the worker needs less than the web process and both apply the same rule to what they share; secrets never appear in an assessment, a problem list, an error, JSON or `util.inspect`; no email credential is `NEXT_PUBLIC_*` or referenced from client code) the readiness decision and `GET /api/health/email` (off is healthy; a chosen provider that is misconfigured, unusable or refused is degraded, never "off"; production with the fake, an unknown name, stray whitespace and a malformed domain are degraded; no variable name or value in the body; no database, fetch, `ensureAddress` or `sendEmail` call), and `config-consistency.test.ts` (162 provider/domain/key/secret combinations through startup of both processes, the check script and readiness: they never disagree; missing, malformed and not_allowed have distinct causes; the smoke script blanks every variable of the environment schema).
- `tests/integration/email-webhook-security.test.ts` (real PostgreSQL, fake provider; it exercises the real `handleInboundWebhook` and the real route, with the FAKE provider's HMAC check: it proves the platform verifies before it reads or writes anything, not that a real adapter's verification is correct, which needs its own contract tests): spies prove the replay ledger, the correlation lookup, the receipt store, the suppression writer and the message fetch are never reached by a forged or stale request; every kind of unverified bounce or complaint (wrong secret, empty secret, wrong bytes, truncated, not hex, altered body, altered timestamp, stale, missing or non-numeric headers, oversized body, through the real route, and a deployment with email off) is rejected with 4xx and a snapshot of the receipts, suppressions, audits, replay ledger, conversations, messages and sends is unchanged; a rejected request leaves the replay key free; the same notifications correctly signed apply (the control).
- `scripts/smoke-production.sh` is HERMETIC: `next start` and `next build` load `.env.production.local`, `.env.local`, `.env.production` and `.env` from the project directory, and never overwrite a variable that is already DEFINED in the process (even empty). `env -u NAME` leaves it undefined, so a developer's `.env` silently filled it in and hid the "incomplete configuration" step. Every server the script starts now goes through `hermetic`, which blanks every variable of the environment schema (`SERVER_ENV_KEYS`) and sets only what the step needs; the script only checks that `.env` files EXIST (never reads or prints them), refuses to run when something already listens on its port, and stops the server it started even where PIDs differ from the OS's (Git Bash on Windows). `.env.prod` is not loaded by Next.js at all. Build with explicit placeholders for `NEXT_PUBLIC_*` (inlined at build time), as CI does.
- **Resend adapter, no Resend account needed, no network:** `src/server/email/resend-provider.test.ts` (request construction against the documented contract, every documented status and error name mapped to retryable / permanent / ambiguous, malformed 2xx, timeouts and aborts, header injection, secrets never printed, construction from the environment with no fallback to the fake), `src/server/email/resend-webhook.test.ts` (the Svix scheme re-implemented independently in `tests/helpers/resend-mock.ts`: valid, missing, malformed, forged, truncated, wrong-version, altered-body, stale and future requests; the explicit event table; only a `Permanent` bounce is a bounce), the Resend cases in `config.test.ts`, `config-consistency.test.ts` and `readiness.test.ts` (web, worker, CLI and readiness agree; production is valid but sending is refused as unverified), and `tests/integration/email-resend.test.ts` (real PostgreSQL: the adapter inside the real outbox, worker, suppression, receipts and replay ledger with a MOCKED API: ambiguous timeouts retried with the same key, permanent errors never retried, an ambiguous outcome ends UNKNOWN not FAILED, suppression before the call, forged webhooks reach no trusted code, `email.received` creates nothing). Run them with `npx vitest run resend` plus the integration variables from the paragraph above. Every one of them runs `forbidNetwork()` and fails if the real `fetch` is called. They prove how the PLATFORM behaves with the adapter; they cannot prove how Resend behaves (see the activation checklist in `docs/email-provider-readiness.md`).
- **Resend inbound (Phase F), no account, no network:** `src/server/email/resend-inbound.test.ts` (the documented response mapped to the platform shape: routing only from `received_for`, sender authentication always `none` whatever the verdicts say, bodies, threading ids, headers of any shape, automation signals, attachments as metadata, a response about another message never believed, and the linear-time HTML-to-text under hostile input), the receiving cases in `resend-provider.test.ts` (the exact documented endpoint, id validation before any URL is built, every status as "not now" or permanent, oversize, no URL of a response ever requested) and `resend-webhook.test.ts` (`email.received` is a verified pointer), and `tests/integration/email-resend-inbound.test.ts` (real PostgreSQL, mocked Resend API: verified webhook -> fetch -> the platform's own routing, ledger and held queue; unknown, disabled and unverified addresses, spoofed metadata, several recipients, duplicates and concurrent duplicates, retries and permanent refusals, the ledger written only after the message, HTML and attachment safety, forged webhooks reaching no trusted code, and bounce-like inbound content changing no receipt, send or suppression). Every one runs `forbidNetwork()`; they prove how the PLATFORM handles what the adapter hands over, not what Resend sends.
- **Held-mail review (Phase G), no provider, no network:** `tests/integration/email-held-review.test.ts` (real PostgreSQL; held mail from the real ingestion path): receiving, listing, viewing and classifying create nothing; list/filter/pagination and the detail; 401/403/200 through the routes; another organization's message, customer and conversation are "not found" with the same answer as a missing one; strict input validation; the lifecycle and its terminal states; explicit conversion in all three modes (customer, conversation, message, preserved provider id, activity and audit actor); no silent merge, archived and non-email targets refused; idempotent repeats; eight concurrent identical conversions and conflicting concurrent ones; an injected failure after the records were created (and one in the audit insert) rolls everything back and a retry succeeds; the database CHECK constraints; the audit contents; hostile HTML and URLs stay inert text and nothing is fetched.
- **Inbound gate and Resend end to end (Phase H), mocked API only, no network:** `tests/integration/email-resend-inbound-gate.test.ts` (real PostgreSQL): in production with the shipped (declared) Resend adapter an authentic `email.received` is acknowledged with no fetch, no ledger entry and no held mail, a forged one is still 401, delivery receipts are not refused by the inbound gate, an organization cannot be enabled and readiness says `unverified`; outside production it is held; with inbound declared verified it is accepted and still held (every verdict combination, missing authentication told apart from failed); duplicates, fetch failures by kind (only 422 and 403 `email_above_quota` are acknowledged; 401, 400, 409 are retried), unroutable mail; and the full notification -> fetch -> held -> review -> explicit conversion path with the audit actor, plus review failure metrics. Unit coverage: `assessInbound` and the two independent gates (`provider-policy.test.ts`, `production-boundary.test.ts`), the documented error table mapped per status and counted by kind (`resend-provider.test.ts`), the verdict extraction for every documented verdict and hostile shapes (`resend-inbound.test.ts`) and the evidence levels (`sender-auth.test.ts`).
- **Inbound acknowledgement and recovery (Phase H follow-up), mocked API only:** `tests/integration/email-inbound-recovery.test.ts` (real PostgreSQL): a closed-gate delivery is acknowledged only with a durable pointer (no customer, conversation, message, held mail or ledger entry); invalid signatures leave nothing; duplicate and concurrent deliveries are one row; a failed or full quarantine is a 5xx; the reconciler is inert while the gate is closed, recovers pointers through the normal pipeline after it opens (leases, backoff, permanent vs retryable, volume limits deferred, expiry), repairs a crash between storing and recording, and a lost HTTP response is a duplicate on redelivery; gauges and alerts. See `docs/email-inbound-acknowledgement.md`.
- `tests/integration/email-outbound-reliability.test.ts` (real PostgreSQL, injected clock, fake provider): the ownership counter vs the retry budget vs provider calls (repeated recovery cycles with an open settle window consume no budget and stay bounded; a lost attempt is one budget unit; `scheduleRetry` and `extendLease` semantics); many workers and reconcilers on one send call the provider once; a worker paused before its call (idempotent provider: refused; lookup-only: one recorded outcome, the residual risk stated); a send that completes after its lease expired but before any takeover; an unavailable lookup (UNKNOWN, later re-check); the queue unavailable while the outbox holds due work (`FlakyQueue`, a queue DOUBLE).
- `tests/integration/email-bullmq-wakeups.test.ts` (**REAL BullMQ and a disposable Redis database 15**, plus the real handler and PostgreSQL): the retained-job-id behaviour of the installed BullMQ reproduced with raw BullMQ; the platform's driver accepts a later wake-up after a finished one; nothing accumulates in Redis; waiting duplicates still dedupe; a wake-up during a running job is dropped and the next is accepted; end to end for `provider_unavailable`, `not_due` and `lost_claim`; many wake-ups deliver once. Skipped without `TEST_REDIS_URL`.
- `src/server/automation/queue/memory.test.ts`: the in-process queue DOUBLE mirrors the rule (not evidence about BullMQ).
- `src/server/email/production-boundary.test.ts`: only `fake` and `resend` are selectable; the Resend adapter is `declared` with no evidence, so production refuses to send with it; the fake is refused in production; the only `EmailProvider` implementation is the fake; nothing declares a provider `verified`.
- Mutation evidence: the retry budget back on the ownership counter, recovery not moving the lease, BullMQ retaining finished wake-ups (7 of 10 real-BullMQ tests fail), the in-process queue never forgetting an id, every retry consuming budget, a shortening `extendLease`, no lease extension, no final lease check, a no-call retry counted, and a second provider construction path: each fails its suite.

## Portfolio deployment pass: configuration, headers and CI

- `src/lib/runtime-config.test.ts`: production fail-fast per process (the worker needs no Clerk keys, the web process does), every missing variable listed at once, no value or fragment of one ever in an error, the process-local queue and realtime drivers refused, the fake and any real email provider refused, a no-op in development and tests.
- `src/lib/csp.test.ts` and `src/proxy.test.ts`: the Clerk Frontend API origin decoded from a publishable key (and nothing accepted that is not a plain host), the widget policy (nonce + `strict-dynamic`, no wildcard, no `frame-ancestors`), baseline headers (HSTS only in production, never `X-Frame-Options` in the shared baseline), a unique nonce per request, `CSP_REPORT_ONLY`, and the matcher: the widget page is matched by the proxy but never handed to Clerk; the visitor API, the loader and the inbound-mail webhook are not matched.
- `scripts/smoke-production.sh` (also a CI step, run against the fresh migrated database so a heartbeat left by a test cannot fool its worker check; it refuses non-local database or Redis URLs unless `SMOKE_ALLOW_NONLOCAL=1`): against a BUILT app it checks that an incomplete production configuration exits naming only variables, that a complete one serves, the headers on `/api/health`, `/widget/*` and `/widget.js`, that the widget page is frameable with a nonce that changes per request, and that `/api/health/background` reports a missing worker. It was run locally against both the webpack and the Turbopack (`npm run build`) production builds.
- **Verified by hand against a production build (not automated, recorded here):** headless Chrome loaded the widget page and the sign-in page under the enforced policy with zero CSP violations (the widget hydrates); a page on another origin could frame the widget but not `/sign-in` (`frame-ancestors 'none'`); the widget visitor SSE stream (`/api/widget/events`) opened (`text/event-stream`, first event `ready`) through the headers; a web process alone gave `/api/health` 200 and `/api/health/background` 503, and with a running worker both 200.
- CI (`.github/workflows/ci.yml`) additionally: a disposable Redis service (the real BullMQ tests run in `npm test`), a guard that the test services are local and named as throwaways, and a fresh UTF-8 database migration plus `migrate diff --exit-code` check. The workflow file itself can only be executed by GitHub Actions; its steps were validated as YAML and each shell step was run locally against equivalent scratch services.

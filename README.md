# AI Customer Operations Platform [![CI](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml)

**An AI-powered customer support and operations platform built with Next.js, TypeScript, PostgreSQL, and Gemini.**

A multi-tenant SaaS application that brings customer management, conversations, knowledge-grounded AI assistance, and deterministic workflow automation into one system.

The platform is designed around a key principle: **AI assists the support team; people retain control over customer-visible replies and state-changing actions.**

[Architecture](docs/architecture.md) · [API Reference](docs/api.md) · [Testing](docs/testing.md) · [Deployment Guide](docs/deployment.md)

## Highlights

- **Multi-tenant security:** Organization-scoped access control with OWNER, ADMIN, and MEMBER roles, backed by PostgreSQL constraints.
- **Operations dashboard.** Open the matching inbox from any queue count, compare conversation volume by channel over 7 or 30 UTC days, and see how open and pending work is distributed across the team.
- **Customer 360:** Customer profiles, tags, notes, and an activity timeline.
- **Shared support inbox:** Conversations across in-app messaging, web chat, the customer portal, and the email foundation.
- **Human-approved AI:** Gemini-powered, knowledge-grounded reply drafts with explicit human approval for customer-visible replies and state-changing tool actions.
- **Knowledge retrieval (RAG):** Article embeddings and semantic retrieval using PostgreSQL and pgvector.
- **Deterministic automation:** Event-driven workflows with background processing, retries, and execution history.
- **Embeddable web chat:** Anonymous visitor sessions, realtime messaging, and handoff to a human.
- **Customer portal:** Authenticated customers can view their conversations and access help articles.
- **Reliability and testing:** Durable domain events, tenant-isolation constraints, security headers, and CI using disposable PostgreSQL and Redis services.

## Screenshots

Captured locally using demo data.

### Shared inbox and AI-assisted support

Review customer conversations, manage priority and assignment, add internal notes, and generate knowledge-grounded reply suggestions. AI drafts remain editable, and customer-facing replies are not sent until a team member sends them.

![Shared inbox with an AI-assisted conversation](docs/screenshots/shared-inbox.png)

### Human-reviewed AI replies

Generate a suggested reply from published knowledge, see which published article it is based on, edit the response, and decide whether to send it.

![AI suggested reply based on the published Refund Policy](docs/screenshots/ai-suggested-reply.png)

### Embeddable web chat

Visitors can ask questions through the embedded widget. Customer-facing AI answers are restricted to published knowledge and can hand off to a human.

![Embedded web chat showing a knowledge-grounded answer](docs/screenshots/web-chat-widget-ai-answer.png)

### Channel and customer experience settings

Configure web chat and the customer portal. The screenshot shows email disabled because this demo has no configured provider or domain.

![Web chat, portal, and email configuration](docs/screenshots/web-chat-settings.png)

## Engineering and quality

- **Architecture:** Modular monolith with a Next.js web application and a separate background worker.
- **Data and jobs:** PostgreSQL, Prisma, pgvector, Redis, and BullMQ.
- **AI:** Gemini with retrieval-grounded responses and human approval boundaries.
- **Validation:** TypeScript, ESLint, Prettier, Vitest, React Testing Library, and GitHub Actions.

The full test suite has **2,211 passing tests** in the reported run. See the [testing guide](docs/testing.md) for the test setup and integration-test requirements.

## Important limitations

- **Email verification.** Local tests use a fake provider. The Resend adapter requires separate verification for production sending and receiving.
- **No billing integration:** Billing is not implemented.
- **No automated browser E2E suite:** Automated tests cover unit, component, and integration behavior; browser checks are separate.
- **Deployment is documented, not automated:** No Dockerfile or platform-specific deployment manifest is included.

See [Known limitations](#known-limitations), the [email documentation](docs/email.md), and the [deployment guide](docs/deployment.md) for details.

## What it does

- **Organizations and access control.** Application-owned organizations and memberships (roles `OWNER`, `ADMIN`, `MEMBER`) on Clerk
  authentication; every query is scoped to the caller's organization, enforced again by composite foreign keys in PostgreSQL ([ADR 003](docs/decisions/003-tenant-isolation.md),
  [authorization](docs/authorization.md)).
- **Customer 360.** Customers, tags, notes and an activity timeline ([customer management](docs/customer-management.md)).
- **Shared inbox.** Conversations across channels (in-app, web chat, customer portal, email), assignment, status and priority, internal notes, and realtime updates over server-sent events ([conversations](docs/conversations.md), [realtime](docs/realtime.md)).
- **Knowledge base, RAG and an AI support agent.** Articles are embedded with Gemini into PostgreSQL/pgvector; the agent drafts grounded replies and can propose actions through tools. **A person approves** every
  customer-visible reply and every state-changing tool call ([knowledge base](docs/knowledge-base.md), [RAG](docs/rag.md), [AI agent](docs/ai-agent.md), [tools and approval](docs/ai-tools.md)).
- **Customer-facing AI (opt-in, read-only).** An organization can let the web chat answer automatically from its knowledge base until a person takes over ([customer AI](docs/customer-ai.md)).
- **Workflow automation.** A deterministic, event-driven engine with a BullMQ worker, retries and execution history ([automations](docs/automations.md)).
- **Web chat widget.** An embeddable launcher and iframe with anonymous visitor sessions, handoff to a person, and realtime messages ([widget](docs/widget.md)).
- **Customer portal.** Invited customers sign in, follow their own conversations, search help articles and edit their name and phone ([portal](docs/portal.md)).
- **Email channel foundation.** A hardened inbound pipeline (sender authentication, replay protection, quotas, held-mail lifecycle), a durable outbound outbox with retries, ambiguous-outcome safety, abuse limits and
  operational tooling. Owners and admins can inspect, classify, reject or convert held messages in **Inbox > Held email**. See [email operations](docs/email-operations.md) and [provider readiness](docs/email-provider-readiness.md).
- **Reliability and operations.** Durable domain events (outbox), structured metrics, separate web and worker health endpoints, security headers and a CSP, and a CI pipeline that applies the migrations to a fresh database ([deployment](docs/deployment.md)).

## Stack

Next.js 16 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS 4 + shadcn/ui · Clerk · PostgreSQL + Prisma 7 + pgvector · Redis + BullMQ · Zod · Pino · Gemini (`@google/genai`) · TanStack Query · Vitest + React Testing Library.

## Architecture in one picture

```
Browser ──▶ Web (Next.js: UI, API routes, SSE, widget page) ──▶ PostgreSQL (+pgvector)   the source of truth
               │                                                    ▲
               └──── Redis (BullMQ queue, realtime fan-out) ◀──▶ Worker (jobs + maintenance loop)
                        Clerk (authentication)        Gemini (AI)
```

Two processes share the database and Redis: the **web** process and the **background worker**. Queue jobs are hints; PostgreSQL holds the state, so a lost job is re-created and a repeated one is harmless
([architecture](docs/architecture.md), [decisions](docs/decisions)).

[View the architecture diagram and design details](docs/architecture.md).

## Getting started (local development)

Requirements: Node.js >= 22, Docker (for local PostgreSQL with pgvector and Redis).

```bash
npm install
cp .env.example .env        # add your Clerk keys and GEMINI_API_KEY (names are documented inside)
docker compose up -d        # PostgreSQL (pgvector) + Redis
npm run db:deploy           # apply migrations
npm run dev                 # web at http://localhost:3000, health at /api/health
npm run worker              # in a second terminal: queue consumer + maintenance (needs Redis)
```

The web app runs without the worker, but automations, customer-facing AI replies and the background-health endpoint need it. Without `GEMINI_API_KEY` the AI features answer 503.

## Scripts

| Script                                             | Purpose                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `npm run dev` / `build` / `start`                  | Next.js                                                                                       |
| `npm run worker`                                   | Background worker (BullMQ consumer + maintenance loop)                                        |
| `npm run typecheck` / `lint` / `format:check`      | TypeScript, ESLint, Prettier                                                                  |
| `npm test`                                         | Vitest (unit tests; integration suites run when `TEST_DATABASE_URL` is set)                   |
| `npm run check`                                    | typecheck + lint + format check + tests                                                       |
| `npm run db:deploy` / `db:migrate` / `db:generate` | Apply migrations (CI, production) / create one (development) / generate client                |
| `npm run db:seed -- --org <slug>`                  | Development only: fake customers for an existing organization                                 |
| `npm run ai:smoke`                                 | Real Gemini check (3 requests); prints scores, never the key                                  |
| `bash scripts/smoke-production.sh`                 | Smoke test of a built app: fail-fast configuration, security headers, health                  |
| `npm run email:resolve-unknown`                    | Operator tool for outbound email in an unknown state ([operations](docs/email-operations.md)) |

## Testing

```bash
npm test                                            # unit and component tests
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ai_ops_test npm test       # + PostgreSQL integration suites
TEST_REDIS_URL=redis://localhost:6379/15 TEST_DATABASE_URL=... npm test                     # + real BullMQ tests
```

The test database is **truncated**: it must be a throwaway whose name contains `test` (the helpers refuse anything else), and the test Redis must be database 15 (it is flushed). The suite has more than 2,100 tests; the
integration tests use a real PostgreSQL and a real Redis and are never faked, only skipped when no test database is configured. The [authenticated Playwright walkthrough](docs/testing.md#browser-playwright-tests) runs separately. CI (`.github/workflows/ci.yml`) runs typecheck,
lint, format, the full suite with disposable PostgreSQL and Redis containers, a fresh-UTF-8-database migration check, the build, and the production smoke script.

## Deployment

The application is two long-running processes (web and worker) plus PostgreSQL with pgvector, Redis, Clerk and Gemini. Server-sent events and the always-on worker make a persistent-process host the right fit, not
per-request serverless functions. Everything needed to release it (environment variables by process, migrations as a controlled step, health checks, security headers, rollback, keeping email disabled) is in
**[docs/deployment.md](docs/deployment.md)**.

## Documentation

- [Architecture](docs/architecture.md) · [Decisions (ADRs)](docs/decisions) · [Database](docs/database.md) · [API](docs/api.md) · [Testing](docs/testing.md)
- [Deployment](docs/deployment.md)
- [Authentication](docs/authentication.md) · [Authorization](docs/authorization.md) · [Server state (TanStack Query)](docs/server-state.md)
- [Customer management](docs/customer-management.md) · [Conversations and inbox](docs/conversations.md) · [Customer portal](docs/portal.md)
- [Knowledge base](docs/knowledge-base.md) · [RAG](docs/rag.md) · [AI agent](docs/ai-agent.md) · [AI conversation policy](docs/ai-conversation-policy.md) · [AI tools and approval](docs/ai-tools.md) · [Customer-facing AI](docs/customer-ai.md)
- [Automations and worker](docs/automations.md) · [Web chat widget](docs/widget.md) · [Realtime](docs/realtime.md)
- Email: [overview](docs/email.md) · [outbound](docs/email-outbound.md) · [operations](docs/email-operations.md) · [adapter contract](docs/email-adapter-contract.md) · [provider readiness](docs/email-provider-readiness.md)

## Known limitations

- **Production email is disabled.** Resend verification is pending. The platform supports delivery receipts, bounce handling and recipient suppression. See the [sandbox verification guide](docs/email-inbound-sandbox-verification.md).
- **No billing.** Stripe is a planned integration; nothing consumes the placeholder variables.
- **Browser coverage** includes the local held-email walkthrough. Interactive Clerk forms and the widget loader remain outside the Playwright suite.
- **Unknown outbound delivery** requires the operator CLI for manual resolution. There is no platform-operator web interface.
- **The widget's "allowed websites" is a guard rail, not a browser-enforced restriction** ([deployment](docs/deployment.md#8-clerk-gemini-and-security-headers)).
- **Deployment is documented, not automated:** there is no Dockerfile or platform manifest, and behaviour behind a transaction-mode database pooler or during a Redis failover has not been exercised.

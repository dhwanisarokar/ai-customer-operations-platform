# AI Customer Operations Platform [![CI](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml)

**An AI-powered customer support and operations platform built with Next.js, TypeScript, PostgreSQL, and Gemini.**

A multi-tenant SaaS application that brings customer management, conversations, knowledge-grounded AI assistance, and deterministic workflow automation into one system.

Staff-facing AI drafts stay editable, and state-changing AI tools require human approval. Organizations can separately enable read-only, knowledge-grounded automatic answers for web chat, with human handoff.

**[Open the live demo](https://ai-customer-operations-platform-two.vercel.app/)** · [CI results](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml)

The dashboard requires Clerk sign-in and organization membership. There are no shared demo credentials. Existing organizations and their customer records remain private.

## Suggested walkthrough

1. Sign up or sign in, then create your own organization through onboarding.
2. Add a sample customer and open a conversation in the inbox.
3. Create and publish a knowledge article, then request an AI reply draft using a question it answers. Review the suggested reply and its sources.
4. Create an automation, trigger its configured event, and inspect its execution history.

Use sample data. The configured inbound email address belongs to one existing organization; creating a workspace does not automatically provision a new mailbox.

[Architecture](docs/architecture.md) · [API Reference](docs/api.md) · [Testing](docs/testing.md) · [Deployment Guide](docs/deployment.md)

## Highlights

- **Multi-tenant security:** Organization-scoped access control with OWNER, ADMIN, and MEMBER roles, backed by PostgreSQL constraints.
- **Operations dashboard.** Open the matching inbox from any queue count, compare conversation volume by channel over 7 or 30 UTC days, and see how open and pending work is distributed across the team.
- **Customer 360:** Customer profiles, tags, notes, and an activity timeline.
- **Shared support inbox:** Conversations across in-app messaging, web chat, the customer portal, and email, with channel filters and handling-mode labels.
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

Configure web chat and the customer portal. This earlier screenshot predates the live inbound email receiver and shows email disabled.

![Web chat, portal, and email configuration](docs/screenshots/web-chat-settings.png)

## Engineering and quality

- **Architecture:** Modular monolith with a Next.js web application and a separate background worker.
- **Data and jobs:** PostgreSQL, Prisma, pgvector, Redis, and BullMQ.
- **AI:** Gemini with retrieval-grounded responses and human approval boundaries.
- **Validation:** TypeScript, ESLint, Prettier, Vitest, React Testing Library, and GitHub Actions.

CI applies migrations to disposable PostgreSQL with pgvector and runs database-backed and real Redis/BullMQ suites, along with typechecking, lint, formatting, a production build, and a smoke test. See the [latest CI run](https://github.com/dhwanisarokar/ai-customer-operations-platform/actions/workflows/ci.yml) for current results and the [testing guide](docs/testing.md) for setup.

### Design decisions worth reviewing

| Decision                                                       | Purpose                                                                                   | Implementation                                                 |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Organization-scoped queries and composite database constraints | Prevent cross-tenant record access and relationships                                      | [Tenant isolation ADR](docs/decisions/003-tenant-isolation.md) |
| Transactional domain-event outbox                              | Store business changes and their events together, then recover publication after failures | [Outbox implementation](src/server/events/outbox.ts)           |
| Separate queue consumer and maintenance loop                   | Process work outside web requests and recover missed jobs                                 | [Worker entry point](scripts/automation-worker.ts)             |
| Human approval for mutating AI tools                           | Recheck authorization when an approved action executes                                    | [AI tools and approval](docs/ai-tools.md)                      |
| Small client pools and separate database pooler modes          | Keep serverless web instances and the worker within database connection limits            | [Database client](src/db/client.ts)                            |

## Important limitations

- **Email scope.** The live Resend receiver places mail for one configured organization into held review. General outbound replies and self-service email-domain setup are deferred.
- **No billing integration:** Billing is not implemented.
- **Browser coverage is limited:** A local authenticated Playwright walkthrough exists and runs separately from CI. Interactive authentication and several product flows remain outside it.
- **Demo availability:** Hosting and provider quotas can interrupt background processing or AI requests. This is a portfolio deployment without an availability guarantee.

See [Known limitations](#known-limitations), the [email documentation](docs/email.md), and the [deployment guide](docs/deployment.md) for details.

## What it does

- **Organizations and access control.** Application-owned organizations and memberships (roles `OWNER`, `ADMIN`, `MEMBER`) on Clerk
  authentication; every query is scoped to the caller's organization, enforced again by composite foreign keys in PostgreSQL ([ADR 003](docs/decisions/003-tenant-isolation.md),
  [authorization](docs/authorization.md)).
- **Customer 360.** Customers, tags, notes and an activity timeline ([customer management](docs/customer-management.md)).
- **Shared inbox.** Conversations across channels (in-app, web chat, customer portal, email), assignment, status and priority, internal notes, and realtime updates over server-sent events ([conversations](docs/conversations.md), [realtime](docs/realtime.md)).
- **Knowledge base, RAG and an AI support agent.** Articles are embedded with Gemini into PostgreSQL/pgvector; the agent drafts grounded replies and can propose actions through tools. **A person approves** every
  staff-drafted reply before sending and every state-changing tool call before execution ([knowledge base](docs/knowledge-base.md), [RAG](docs/rag.md), [AI agent](docs/ai-agent.md), [tools and approval](docs/ai-tools.md)).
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

The test database is **truncated**: it must be a throwaway whose name contains `test` (the helpers refuse anything else), and the test Redis must be database 15 (it is flushed). Database-backed integration suites use real PostgreSQL, and BullMQ suites use real Redis; those suites are skipped when their test services are not configured. The [authenticated Playwright walkthrough](docs/testing.md#browser-playwright-tests) runs separately. CI (`.github/workflows/ci.yml`) runs typecheck,
lint, format, the full suite with disposable PostgreSQL and Redis containers, a fresh-UTF-8-database migration check, the build, and the production smoke script.

## Deployment

The live demo separates the Next.js web app from its persistent BullMQ worker.

```mermaid
flowchart LR
  Browser[Browser] --> Web[Next.js on Vercel / Mumbai]
  Web --> DB[(Supabase / pgvector)]
  Web --> Redis[(Upstash Redis)]
  Redis --> Worker[BullMQ worker on Railway]
  Worker --> DB
  Worker --> Redis
  Web --> Gemini[Gemini]
  Worker --> Gemini
  Resend[Resend inbound webhook] --> Receiver[Review-only Vercel receiver]
  Receiver --> DB
```

Both app and worker share the database and Redis. Vercel uses Supabase's Transaction pooler; the persistent worker uses its Session pooler. The receiver has a separate restricted database login. SSE clients reconnect and refetch when their stream ends; the worker runs independently of those requests.

[Dockerfile.worker](Dockerfile.worker) starts the worker, and [vercel.json](vercel.json) places web functions near the database. The main app and email receiver are separate Vercel projects. Environment variables, migration steps, health checks, and rollback guidance are in the [deployment guide](docs/deployment.md).

## Documentation

- [Architecture](docs/architecture.md) · [Decisions (ADRs)](docs/decisions) · [Database](docs/database.md) · [API](docs/api.md) · [Testing](docs/testing.md)
- [Deployment](docs/deployment.md)
- [Authentication](docs/authentication.md) · [Authorization](docs/authorization.md) · [Server state (TanStack Query)](docs/server-state.md)
- [Customer management](docs/customer-management.md) · [Conversations and inbox](docs/conversations.md) · [Customer portal](docs/portal.md)
- [Knowledge base](docs/knowledge-base.md) · [RAG](docs/rag.md) · [AI agent](docs/ai-agent.md) · [AI conversation policy](docs/ai-conversation-policy.md) · [AI tools and approval](docs/ai-tools.md) · [Customer-facing AI](docs/customer-ai.md)
- [Automations and worker](docs/automations.md) · [Web chat widget](docs/widget.md) · [Realtime](docs/realtime.md)
- Email: [overview](docs/email.md) · [outbound](docs/email-outbound.md) · [operations](docs/email-operations.md) · [adapter contract](docs/email-adapter-contract.md) · [provider readiness](docs/email-provider-readiness.md)

## Known limitations

- **Outbound email is deferred.** Inbound mail is live for one configured address and held for staff review. Additional organizations do not receive a mailbox automatically; self-service domain and address setup is in [planned work](TODO.md). See the [sandbox verification guide](docs/email-inbound-sandbox-verification.md).
- **No billing.** Stripe is a planned integration; nothing consumes the placeholder variables.
- **Browser coverage** includes the local held-email walkthrough. Interactive Clerk forms and the widget loader remain outside the Playwright suite.
- **Unknown outbound delivery** requires the operator CLI for manual resolution. There is no platform-operator web interface.
- **The widget's "allowed websites" is a guard rail, not a browser-enforced restriction** ([deployment](docs/deployment.md#8-clerk-gemini-and-security-headers)).
- **Deployment coverage:** The live app uses Vercel, Railway, Supabase, and Upstash. Redis failover, sustained-load capacity, and recovery under cloud-provider outages have not been validated.

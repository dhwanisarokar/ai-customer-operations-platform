# Resend notification receiver on Vercel

This deployment exposes one Node.js function at `POST /api/email/inbound`. It runs while the developer computer is off. The dashboard, Clerk, workers, and outbound mail stay outside this deployment. [Vercel Hobby](https://vercel.com/pricing) is for personal, non-commercial use within free limits.

**Review-only mode** saves a signed notification in `email_inbound_pending`, fetches its message from Resend and stores eligible mail in **Inbox → Held email**. A staff member decides whether to convert it. The receiver has no path to send, match customers or create conversations. The general application's [production verification gate](email-inbound-sandbox-verification.md) remains closed.

Routing uses one explicitly configured organization and a single matching `received_for` envelope recipient. To and Cc are display fields. The receiver ignores automated messages, loops, unsupported recipients and permanently unreadable mail. It stores plain text and attachment metadata only. The database records the outcome, resolves the notification and inserts any held message in one transaction.

## 1. Prepare the database

1. Confirm `20261028000000_email_inbound_pending` is applied. Review [Supabase Data API access](https://supabase.com/docs/guides/api/securing-your-api) before enabling public traffic. For a Prisma-only deployment, review [the nine-table restriction](../scripts/sql/supabase-email-access.sql) with the project owner. It removes access for Data API clients using anonymous and authenticated roles. Do not apply it if other clients depend on those grants.
2. In Supabase SQL Editor, run [the one-time receiver setup](../scripts/sql/resend-receiver.sql) as the table owner. It creates a dedicated login and grants access to one fixed operation. It fails if that role or schema already exists. Do not grant this login application table access.
3. Set a unique random password for `email_receiver` privately. From a trusted PostgreSQL client connected as the database administrator, use the interactive psql command `\password email_receiver`. Keep it in your password manager. Avoid putting passwords in SQL history or chat.
4. In Supabase **Connect → Transaction pooler**, copy the shared pooler host and project reference. Use the [transaction pooler](https://supabase.com/docs/guides/database/connecting-to-postgres) on port 6543. Build the secret locally with the receiver's URL-encoded password and no query parameters.

   ```text
   postgresql://email_receiver.PROJECT_REF:ENCODED_PASSWORD@POOLER_HOST:6543/postgres
   ```

5. For review-only processing, run [resend-review.sql](../scripts/sql/resend-review.sql) once as the table owner. Bind the verified support address to its intended organization using the following template. Check that exactly one row was inserted. The receiver cannot modify this mapping. Conflicting or disabled application email settings block processing.

   ```sql
   INSERT INTO inbound_private.review_route (recipient, org)
   SELECT 'support@example.test', id FROM public.organizations
   WHERE slug = 'your-organization';
   ```

## 2. Build and link the isolated project

The build embeds the public Supabase Root 2021 CA from `scripts/certs/prod-ca-2021.crt` for this database connection. Keep hostname and certificate checks enabled. When Supabase rotates its root, get the replacement public certificate from the project's database SSL settings, review it, rebuild and redeploy.

From the repository root with dependencies installed, run these PowerShell commands. Only the generated folder should be linked. Do not import the repository root as this Vercel project.

```powershell
npm run email:build-receiver
Set-Location out/resend-receiver
npx vercel login
npx vercel link
```

Choose your personal Hobby account, create a new project, use the current directory and the **Other** framework preset. Keep the build and output settings at their defaults. The build produces a [Node.js function](https://vercel.com/docs/functions/runtimes/node-js) and a minimal package manifest. Verify the project name in `.vercel/project.json` before deploying.

## 3. Add production secrets and deploy

Use the [Vercel CLI prompts](https://vercel.com/docs/cli/env) below or Project Settings → Environment Variables. Keep the secrets scoped to Production.

- `INBOUND_DATABASE_URL` holds the restricted receiver URL from step 1.
- `EMAIL_WEBHOOK_SECRET` holds the signing secret for the existing Resend webhook. Find it on that webhook's details page. Do not use the Resend API key.
- `EMAIL_PROVIDER_API_KEY` enables review-only processing after the mailbox is bound. Resend requires a full-access key to retrieve received mail. Keep it sensitive and scoped to this receiver. Omitting it enables capture only, which stores notification identifiers without fetching messages.

```powershell
npx vercel env add INBOUND_DATABASE_URL --environment production --sensitive
npx vercel env add EMAIL_WEBHOOK_SECRET --environment production --sensitive
npx vercel env add EMAIL_PROVIDER_API_KEY --environment production --sensitive
npx vercel --prod
```

## 4. Verify before switching traffic

Use the stable production domain assigned in Project Settings → Domains. It must be reachable without a Vercel login. Do not share a protection bypass token. Check the following from PowerShell.

```powershell
$endpoint = 'https://YOUR-PROJECT.vercel.app/api/email/inbound'
curl.exe -i $endpoint
curl.exe -i -X POST --data-raw '{}' $endpoint
```

Expect 405 for GET and 400 for an unsigned POST. A 503 on the unsigned probe means configuration needs attention. These checks do not test database connectivity.

When ready to switch, edit the existing Resend webhook endpoint and retain only `email.received`. Verify the [signing secret](https://resend.com/docs/webhooks/verify-webhooks-requests) still matches. Send a fresh test message to the support address, then replay its notification once. Expect 200 `held`, one new review item and 200 `duplicate` on replay. In capture-only mode expect `quarantined` and a pending row.

Transient failures return 503 to request provider retries. Check credentials, TLS, database permissions and queue capacity. Never disable certificate verification. This function processes one notification per invocation. For older pending notifications or exhausted retries, fix the cause and replay the event from Resend while its message is still available. Monitor the queue with the following query.

```sql
SELECT status, count(*) FROM public.email_inbound_pending GROUP BY status;
```

Pause the webhook in Resend to stop delivery. Retain the queue for reconciliation. Rebuild from the repository root and deploy from the same linked folder after code changes.

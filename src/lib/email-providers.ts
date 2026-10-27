/**
 * The email providers this build can run: the ONE list that both the environment schema (`env.ts`, which refuses any other
 * `EMAIL_PROVIDER`) and the configuration contract (`src/server/email/config.ts`) read, so they can never disagree about which
 * names exist. `fake` is an in-memory test double (never in production). A real adapter adds its name here, together with the
 * evidence process in docs/email-provider-readiness.md; `production-boundary.test.ts` fails until it does.
 */
export const KNOWN_EMAIL_PROVIDERS = ["fake", "resend"] as const;
export type KnownEmailProvider = (typeof KNOWN_EMAIL_PROVIDERS)[number];

import { isValidEmailDomain } from "@/lib/email-domain";
import { KNOWN_EMAIL_PROVIDERS as KNOWN } from "@/lib/email-providers";
import { invalidServerEnvKeys } from "@/lib/env";
import { decodeSigningSecret } from "./resend-webhook";
import { Secret } from "./secret";

/**
 * THE EMAIL CONFIGURATION CONTRACT (Phase D): which variables a provider needs, per process, and what "missing" and "malformed"
 * mean. One pure function decides it (`assessEmailConfig`); `src/lib/runtime-config.ts` runs it at startup of the web process and
 * of the worker (so both apply the SAME rules), `readiness.ts` reports it, and `scripts/check-email-config.ts` lets an operator
 * check a configuration without starting anything or contacting a provider.
 *
 * No provider is selected yet, so the contract is deliberately provider-NEUTRAL and covers only what the existing
 * `EmailProvider` interface genuinely needs: an API credential (send, look a send up, fetch inbound mail, confirm an
 * address), a webhook signing secret (verify inbound and delivery notifications) and the platform domain. Account ids, regions
 * and endpoints are provider-specific and are added with the adapter that needs them, not guessed here. The SENDER identity is
 * not a variable: every organization sends from `<its chosen name>@EMAIL_PLATFORM_DOMAIN` (see `settings.ts`).
 *
 * Per process (a live provider):
 *   web:    EMAIL_PROVIDER, EMAIL_PLATFORM_DOMAIN, EMAIL_PROVIDER_API_KEY, EMAIL_WEBHOOK_SECRET
 *   worker: EMAIL_PROVIDER, EMAIL_PROVIDER_API_KEY   (it sends; it never verifies a webhook and never builds an address)
 *
 * Rules that never bend:
 *   - results carry variable NAMES and a kind (`missing` / `malformed` / `not_allowed`), never a value or a fragment of one;
 *   - `fake` needs nothing and is refused in production; there is NO fallback from a live provider to the fake;
 *   - the secrets are `Secret` objects (they print as `[redacted]`) and exist only in server code;
 *   - nothing here contacts a provider: validating a configuration is a pure check of the environment.
 */

export const EMAIL_ENV = {
  provider: "EMAIL_PROVIDER",
  platformDomain: "EMAIL_PLATFORM_DOMAIN",
  apiKey: "EMAIL_PROVIDER_API_KEY",
  webhookSecret: "EMAIL_WEBHOOK_SECRET",
} as const;

/** The providers this build can run. The fake is a test double; a real adapter adds its name here when it exists. */
export const KNOWN_EMAIL_PROVIDERS: readonly string[] = KNOWN;

export type EmailProcessRole = "web" | "worker";

export type EmailConfigProblem = {
  variable: string;
  /**
   * missing: not set (or blank); malformed: set but not usable (wrong shape, too short, unknown name);
   * not_allowed: a valid value that this environment must not use (the fake in production).
   */
  kind: "missing" | "malformed" | "not_allowed";
};

export type EmailConfigState =
  /** `EMAIL_PROVIDER` is unset: the email channel is off. Not a problem. */
  | "disabled"
  /** The fake provider outside production: nothing else is needed. */
  | "fake"
  /** A live provider with everything this process needs. */
  | "ready"
  | "misconfigured";

export type EmailConfigAssessment = {
  state: EmailConfigState;
  problems: EmailConfigProblem[];
  /** Things that are harmless but probably not intended (email variables set while no provider is chosen). */
  warnings: string[];
};

type Source = Record<string, string | undefined>;

const value = (source: Source, name: string): string | undefined => {
  const raw = source[name];
  return raw !== undefined && raw.trim().length > 0 ? raw.trim() : undefined;
};

/** Printable ASCII without whitespace: what an API key or a signing secret looks like. Length bounds are sanity checks. */
const printable = (text: string, min: number, max: number) =>
  text.length >= min && text.length <= max && /^[\x21-\x7e]+$/.test(text);

/**
 * Provider-specific shapes of the shared credential variables. Resend's API keys look like `re_...` (its documentation shows
 * `Authorization: Bearer re_xxxxxxxxx`) and its webhook signing secret is Svix's `whsec_<base64>`, which must decode to a usable
 * HMAC key. A provider without an entry only gets the generic printable-text rule.
 */
const CREDENTIAL_RULES: Record<
  string,
  { apiKey?: (text: string) => boolean; webhookSecret?: (text: string) => boolean }
> = {
  resend: {
    apiKey: (text) => /^re_[!-~]{6,500}$/.test(text),
    webhookSecret: (text) => decodeSigningSecret(text) !== null,
  },
};

export const API_KEY_LENGTH = { min: 8, max: 512 } as const;
/** A signing secret shorter than this is guessable; providers issue far longer ones. */
export const WEBHOOK_SECRET_LENGTH = { min: 24, max: 512 } as const;

export function assessEmailConfig(
  role: EmailProcessRole,
  source: Source,
  options: { production: boolean; knownProviders?: readonly string[] },
): EmailConfigAssessment {
  const known = options.knownProviders ?? KNOWN_EMAIL_PROVIDERS;
  const problems: EmailConfigProblem[] = [];
  const warnings: string[] = [];
  // The provider NAME is matched exactly, like the environment schema does: only an unset or empty value means "off"; stray
  // whitespace or another case is a malformed name, never a quietly corrected one.
  const rawProvider = source[EMAIL_ENV.provider];
  const provider = rawProvider === undefined || rawProvider === "" ? undefined : rawProvider;

  if (provider === undefined) {
    for (const name of [EMAIL_ENV.platformDomain, EMAIL_ENV.apiKey, EMAIL_ENV.webhookSecret]) {
      if (value(source, name) !== undefined) {
        warnings.push(
          `${name} is set but ${EMAIL_ENV.provider} is not: email stays off and it is ignored`,
        );
      }
    }
    return { state: "disabled", problems, warnings };
  }

  if (!known.includes(provider)) {
    return {
      state: "misconfigured",
      problems: [{ variable: EMAIL_ENV.provider, kind: "malformed" }],
      warnings,
    };
  }

  if (provider === "fake") {
    // A test double: no credentials, and never in production (there is no fallback in either direction).
    if (options.production) {
      return {
        state: "misconfigured",
        problems: [{ variable: EMAIL_ENV.provider, kind: "not_allowed" }],
        warnings,
      };
    }
    return { state: "fake", problems, warnings };
  }

  // A live provider: what this process needs, with missing and malformed told apart.
  const check = (name: string, valid: (text: string) => boolean) => {
    const text = value(source, name);
    if (text === undefined) problems.push({ variable: name, kind: "missing" });
    else if (!valid(text)) problems.push({ variable: name, kind: "malformed" });
  };
  if (role === "web") check(EMAIL_ENV.platformDomain, isValidEmailDomain);
  const rules = CREDENTIAL_RULES[provider];
  check(
    EMAIL_ENV.apiKey,
    (text) =>
      printable(text, API_KEY_LENGTH.min, API_KEY_LENGTH.max) && (rules?.apiKey?.(text) ?? true),
  );
  if (role === "web") {
    check(
      EMAIL_ENV.webhookSecret,
      (text) =>
        printable(text, WEBHOOK_SECRET_LENGTH.min, WEBHOOK_SECRET_LENGTH.max) &&
        (rules?.webhookSecret?.(text) ?? true),
    );
  }
  return { state: problems.length > 0 ? "misconfigured" : "ready", problems, warnings };
}

/**
 * THE decision every consumer uses (startup of the web process and of the worker, `GET /api/health/email`, `npm run
 * email:check-config`, `loadEmailProviderConfig`): `assessEmailConfig` plus what the environment schema (`env.ts`) says about
 * the email variables, because that schema is what actually stops a process. Without it the CLI could call a value usable that
 * startup refuses (`EMAIL_PROVIDER=" fake "`, a malformed `EMAIL_PLATFORM_DOMAIN` while email is off, an out-of-range
 * `EMAIL_OUTBOUND_*`). One list of providers, one function: they cannot disagree.
 *
 * `options.knownProviders` is a TEST SEAM (it lets tests exercise a live provider although the build knows none); with it the
 * schema's provider check is skipped, because the schema knows only the real list. Production code never passes it.
 */
export function evaluateEmailConfiguration(
  role: EmailProcessRole,
  source: Source,
  options: { production: boolean; knownProviders?: readonly string[] },
): EmailConfigAssessment {
  const assessment = assessEmailConfig(role, source, options);
  const schemaProblems = invalidServerEnvKeys(source).filter(
    (name) => name.startsWith("EMAIL_") && !(options.knownProviders && name === EMAIL_ENV.provider),
  );
  const extra: EmailConfigProblem[] = schemaProblems
    .filter((name) => !assessment.problems.some((problem) => problem.variable === name))
    .map((variable) => ({ variable, kind: "malformed" as const }));
  if (extra.length === 0) return assessment;
  return { ...assessment, state: "misconfigured", problems: [...assessment.problems, ...extra] };
}

/** One line per problem, names and kinds only (this is what startup errors, the check script and the logs show). */
export function describeEmailProblems(problems: readonly EmailConfigProblem[]): string[] {
  return problems.map((problem) => {
    switch (problem.kind) {
      case "missing":
        return `${problem.variable} is missing`;
      case "malformed":
        return `${problem.variable} is malformed`;
      case "not_allowed":
        return `${problem.variable} has a value that is not allowed in production`;
    }
  });
}

export type EmailProviderConfig = {
  provider: string;
  /** Web only (the worker never builds an organization address). */
  platformDomain: string | null;
  apiKey: Secret;
  /** Web only (the worker never verifies a webhook). */
  webhookSecret: Secret | null;
};

export class EmailConfigError extends Error {
  readonly problems: readonly EmailConfigProblem[];
  constructor(role: EmailProcessRole, problems: readonly EmailConfigProblem[]) {
    super(
      `Invalid email provider configuration for the ${role} process: ${describeEmailProblems(problems).join("; ")}`,
    );
    this.name = "EmailConfigError";
    this.problems = problems;
  }
}

/**
 * The typed configuration a LIVE adapter is built from (the only way an adapter should read these variables). Throws
 * `EmailConfigError` (names only) unless the assessment is `ready`; returns null when email is off or the fake is in use,
 * because neither has credentials. It reads the environment it is given and contacts nothing.
 */
export function loadEmailProviderConfig(
  role: EmailProcessRole,
  source: Source,
  options: { production: boolean; knownProviders?: readonly string[] },
): EmailProviderConfig | null {
  const assessment = evaluateEmailConfiguration(role, source, options);
  if (assessment.state === "misconfigured") throw new EmailConfigError(role, assessment.problems);
  if (assessment.state !== "ready") return null;
  return {
    provider: value(source, EMAIL_ENV.provider)!,
    platformDomain: role === "web" ? value(source, EMAIL_ENV.platformDomain)! : null,
    apiKey: new Secret(value(source, EMAIL_ENV.apiKey)!),
    webhookSecret: role === "web" ? new Secret(value(source, EMAIL_ENV.webhookSecret)!) : null,
  };
}
